const fs = require('fs');
const path = require('path');
const { EnetPeer, UdpSocket, ConnectionState, DeliveryMode } = require('./src/enet');
const { V, GpBinaryV18 } = require('./src/ser');
const { ServerManager, parseConfigContent } = require('./src/server/server_manager');
const { OpCodes, DictKeyCodes } = require('./src/server/codes');

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function map(entries) {
    const m = new Map();
    for (const [k, v] of entries) m.set(k, v);
    return m;
}

function assert(cond, message) {
    if (!cond) throw new Error('断言失败: ' + message);
}

class UdpPhotonClient {
    constructor(name) {
        this.name = name;
        this.states = [];
        this.sock = new UdpSocket(() => {});
        this.sock.bindAny(0, false);
        this.peer = new EnetPeer({ mtu: 1200, channel_count: 2, time_ping_interval_ms: 500 });
        this.peer.on_log_message = () => {};
        this.peer.on_state_changed = (state) => this.states.push(state);
        this.peer.on_payload_command = (cmd) => this.onPayload(cmd);
        this.waiters = new Map();
        this.events = [];
        this.protocol = new GpBinaryV18();
        this.timer = setInterval(() => this.peer.service(), 3);
    }

    onPayload(cmd) {
        let msg;
        try {
            msg = this.protocol.deserialize(cmd.payload);
        } catch (e) {
            return;
        }
        if (msg.kind === 'opresp' || msg.kind === 'internal_resp') {
            const arr = this.waiters.get(msg.operation_code);
            if (arr && arr.length) arr.shift()(msg);
        } else if (msg.kind === 'event') {
            this.events.push(msg);
        } else if (msg.kind === 'initresp') {
            const arr = this.waiters.get('initresp');
            if (arr && arr.length) arr.shift()(msg);
        }
    }

    async connect(host, port) {
        await sleep(20);
        this.sock.setOnMessage((data) => this.peer.handleIncomingDatagram(data));
        if (!this.peer.connect(this.sock, host, port)) throw new Error('UDP 连接失败');
        const deadline = Date.now() + 4000;
        while (this.peer.state !== ConnectionState.Connected) {
            if (Date.now() > deadline) throw new Error('UDP 连接超时');
            await sleep(10);
        }
        await sleep(20);
    }

    send(msg, encrypted) {
        const payload = this.protocol.serialize(msg, encrypted);
        if (!this.peer.sendPayload(payload, { channel: 0, mode: DeliveryMode.Reliable })) throw new Error('UDP 发送失败');
    }

    async init(appId) {
        const p = this.waitResponse('initresp');
        this.send({
            kind: 'init',
            protocol_major: 1,
            protocol_minor: 8,
            client_sdk_id: 15,
            ipv6: false,
            version_major: 4,
            version_minor: 1,
            version_patch: 6,
            version_revision: 8,
            app_id: appId
        }, false);
        await p;
        await sleep(15);
    }

    waitResponse(key, timeoutMs = 4000) {
        return new Promise((resolve, reject) => {
            const arr = this.waiters.get(key) || [];
            const wrapped = (msg) => {
                clearTimeout(timer);
                resolve(msg);
            };
            const timer = setTimeout(() => {
                const list = this.waiters.get(key);
                if (list) {
                    const idx = list.indexOf(wrapped);
                    if (idx >= 0) list.splice(idx, 1);
                }
                reject(new Error(`UDP 等待响应超时，key=${key}`));
            }, timeoutMs);
            arr.push(wrapped);
            this.waiters.set(key, arr);
        });
    }

    async req(op, params, encrypted = false) {
        const p = this.waitResponse(op);
        this.send({ kind: 'opreq', operation_code: op, parameters: params || new Map() }, encrypted);
        return p;
    }

    async httpInitToken(host, port, appId, token) {
        const initP = this.waitResponse('initresp');
        const authP = this.waitResponse(OpCodes.Auth.AuthenticateOnce);
        const tokenBytes = Buffer.from(token, 'utf8');
        const body = Buffer.concat([Buffer.from([0x00, tokenBytes.length & 0xff]), tokenBytes]);
        const reqText = `POST /?init&app=${encodeURIComponent(appId)}&clientversion=4.1.6.8&protocol=GpBinaryV18&sid=30 HTTP/1.1\r\nHost: ${host}:${port}\r\nContent-Length: ${body.length}\r\n\r\n`;
        const payload = Buffer.concat([Buffer.from(reqText, 'latin1'), body]);
        if (!this.peer.sendPayload(payload, { channel: 0, mode: DeliveryMode.Reliable })) throw new Error('UDP HTTP Init 发送失败');
        await initP;
        return authP;
    }

    waitEvent(code, timeoutMs = 4000) {
        const start = Date.now();
        return new Promise((resolve, reject) => {
            const timer = setInterval(() => {
                const found = this.events.find(e => e.event_code === code);
                if (found) {
                    clearInterval(timer);
                    resolve(found);
                } else if (Date.now() - start > timeoutMs) {
                    clearInterval(timer);
                    reject(new Error(`UDP 等待事件超时，code=${code}`));
                }
            }, 10);
        });
    }

    close() {
        try { this.peer.disconnect(false); } catch (e) {}
        setTimeout(() => {
            clearInterval(this.timer);
            try { this.sock.close(); } catch (e) {}
        }, 120);
    }
}

async function main() {
    const idleSeconds = Number(process.env.LUXON_IDLE_SECONDS || 15);
    const cfg = {
        host: process.env.LUXON_HOST || '127.0.0.1',
        namePort: Number(process.env.LUXON_NAME_PORT || 5058),
        masterPort: Number(process.env.LUXON_MASTER_PORT || 5055),
        gamePort: Number(process.env.LUXON_GAME_PORT || 5056),
        appId: 'idle-test-app',
        appVersion: '1.0'
    };
    const base = parseConfigContent(fs.readFileSync(path.join(__dirname, 'config.yml'), 'utf8'));
    base.no_banner = true;
    base.plugins = { enabled: false, directory: 'plugins', disable: [], config: {} };
    let manager = null;
    const clients = [];
    try {
        manager = new ServerManager(base);
        manager.run();
        await sleep(250);
        const name = new UdpPhotonClient('name');
        clients.push(name);
        await name.connect(cfg.host, cfg.namePort);
        await name.init(cfg.appId);
        const auth = await name.req(OpCodes.Auth.Authenticate, map([
            [DictKeyCodes.LoadBalancing.ApplicationId, V.str(cfg.appId)],
            [DictKeyCodes.LoadBalancing.AppVersion, V.str(cfg.appVersion)],
            [DictKeyCodes.LoadBalancing.UserId, V.str('idle-user')]
        ]));
        assert(auth.return_code === 0, '名称服务器认证');
        const token = auth.parameters.get(DictKeyCodes.LoadBalancing.Token).v;
        name.close();
        await sleep(180);

        const master = new UdpPhotonClient('master');
        clients.push(master);
        await master.connect(cfg.host, cfg.masterPort);
        const masterAuth = await master.httpInitToken(cfg.host, cfg.masterPort, cfg.appId, token);
        assert(masterAuth.return_code === 0, '主控服务器认证');
        const lobby = await master.req(OpCodes.Lobby.JoinLobby, new Map());
        assert(lobby.return_code === 0, '加入大厅');
        console.log(`[空闲测试] 大厅保持连接 ${idleSeconds} 秒...`);
        await sleep(idleSeconds * 1000);
        assert(master.peer.state === ConnectionState.Connected, '大厅空闲后客户端连接仍为已连接');
        assert(master.states.every(s => s !== ConnectionState.Disconnected && s !== ConnectionState.Stale), '大厅空闲没有断线状态');
        const pingResp = await master.req(OpCodes.Lite.Ping, new Map());
        assert(pingResp.return_code === 0, '空闲后应用层 Ping 响应');
        const create = await master.req(OpCodes.Matchmaking.CreateGame, map([[DictKeyCodes.GameAndActor.GameId, V.str('idle-room')]]));
        assert(create.return_code === 0, '空闲后仍可创建房间');
        const gameToken = create.parameters.get(DictKeyCodes.LoadBalancing.Token).v;
        master.close();
        await sleep(180);

        const game = new UdpPhotonClient('game');
        clients.push(game);
        await game.connect(cfg.host, cfg.gamePort);
        const gameAuth = await game.httpInitToken(cfg.host, cfg.gamePort, cfg.appId, gameToken);
        assert(gameAuth.return_code === 0, '游戏服务器认证');
        const join = await game.req(OpCodes.Matchmaking.JoinGame, map([[DictKeyCodes.GameAndActor.GameId, V.str('idle-room')]]));
        assert(join.return_code === 0, '加入房间');
        console.log(`[空闲测试] 房间保持连接 ${idleSeconds} 秒...`);
        await sleep(idleSeconds * 1000);
        assert(game.peer.state === ConnectionState.Connected, '房间空闲后客户端连接仍为已连接');
        assert(game.states.every(s => s !== ConnectionState.Disconnected && s !== ConnectionState.Stale), '房间空闲没有断线状态');
        game.send({
            kind: 'opreq',
            operation_code: OpCodes.Lite.RaiseEvent,
            parameters: map([
                [DictKeyCodes.RoutingAndEvents.Code, V.u8(200)],
                [DictKeyCodes.RoutingAndEvents.Data, V.str('still-alive')],
                [DictKeyCodes.RoutingAndEvents.ReceiverGroup, V.u8(1)]
            ])
        });
        const ev = await game.waitEvent(200);
        assert(ev.parameters.get(DictKeyCodes.RoutingAndEvents.Data).v === 'still-alive', '空闲后事件仍可用');
        console.log('[空闲测试] UDP 长时间空闲连接测试通过');
        game.close();
        await sleep(150);
    } catch (e) {
        console.error('[空闲测试] 失败:', e && e.stack ? e.stack : e);
        process.exitCode = 1;
    } finally {
        for (const c of clients) {
            try { c.close(); } catch (e) {}
        }
        if (manager) {
            try { manager.stop(); } catch (e) {}
        }
        await sleep(150);
        setTimeout(() => process.exit(process.exitCode || 0), 50);
    }
}

main();
