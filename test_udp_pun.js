const path = require('path');
const { EnetPeer, UdpSocket, ConnectionState, DeliveryMode } = require('./src/enet');
const { V, Hashtable, GpBinaryV18, GpBinaryV16 } = require('./src/ser');
const { ServerManager } = require('./src/server/server_manager');

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function map(entries) {
    const m = new Map();
    for (const [k, v] of entries) m.set(k, v);
    return m;
}

class UdpPhotonClient {
    constructor(name) {
        this.name = name;
        this.sock = new UdpSocket(() => {});
        this.sock.bindAny(0, false);
        this.peer = new EnetPeer({ mtu: 1200, channel_count: 2, time_ping_interval_ms: 500 });
        this.peer.on_log_message = () => {};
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
        await sleep(30);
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

    async init(appId, version) {
        const p = new Promise((resolve, reject) => {
            const arr = this.waiters.get('initresp') || [];
            arr.push(resolve);
            this.waiters.set('initresp', arr);
            setTimeout(() => reject(new Error('InitResponse 超时')), 4000);
        });
        const major = 1;
        const minor = version === '1.6' ? 6 : 8;
        this.send({
            kind: 'init',
            protocol_major: major,
            protocol_minor: minor,
            client_sdk_id: 15,
            ipv6: false,
            version_major: 4,
            version_minor: 1,
            version_patch: 6,
            version_revision: 8,
            app_id: appId
        }, false);
        if (version === '1.6') this.protocol = new GpBinaryV16();
        await p;
        await sleep(20);
    }

    waitResponse(key, timeoutMs = 4000) {
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error(`UDP 等待响应超时，key=${key}`)), timeoutMs);
            const wrapped = (msg) => {
                clearTimeout(timer);
                resolve(msg);
            };
            const arr = this.waiters.get(key) || [];
            arr.push(wrapped);
            this.waiters.set(key, arr);
        });
    }

    async req(op, params, encrypted = false) {
        const p = this.waitResponse(op);
        this.send({ kind: 'opreq', operation_code: op, parameters: params || new Map() }, encrypted);
        return p;
    }

    async httpInitToken(host, port, appId, token, version) {
        this.protocol = version === '1.6' ? new GpBinaryV16() : new GpBinaryV18();
        const initP = this.waitResponse('initresp');
        const authP = this.waitResponse(231);
        const tokenBytes = Buffer.from(token, 'utf8');
        const body = Buffer.concat([Buffer.from([0x00, tokenBytes.length & 0xff]), tokenBytes]);
        const protoName = version === '1.6' ? 'GpBinaryV16' : 'GpBinaryV18';
        const reqText = `POST /?init&app=${encodeURIComponent(appId)}&clientversion=4.1.6.8&protocol=${protoName}&sid=30 HTTP/1.1\r\nHost: ${host}:${port}\r\nContent-Length: ${body.length}\r\n\r\n`;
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
        }, 140);
    }
}

async function runUdpFlow(cfg, label, version) {
    const host = cfg.host;
    const appId = cfg.appId;
    const appVersion = cfg.appVersion;
    const user = `udp-${label}`;
    const roomName = `udp-room-${label}`;
    const clients = [];
    try {
        const nameClient = new UdpPhotonClient(`${label}-名称`);
        clients.push(nameClient);
        await nameClient.connect(host, cfg.namePort);
        await nameClient.init(appId, version);
        const regions = await nameClient.req(220, new Map());
        if (regions.return_code !== 0) throw new Error(`获取区域失败: ${regions.debug_message}`);
        if (!regions.parameters.get(210) || !regions.parameters.get(230)) throw new Error('区域响应缺少字段');
        const auth1 = await nameClient.req(230, map([
            [224, V.str(appId)],
            [220, V.str(appVersion)],
            [225, V.str(user)]
        ]));
        if (auth1.return_code !== 0) throw new Error(`名称服务器认证失败: ${auth1.debug_message}`);
        const token1 = auth1.parameters.get(221).v;
        nameClient.close();
        await sleep(160);

        const masterClient = new UdpPhotonClient(`${label}-主控`);
        clients.push(masterClient);
        await masterClient.connect(host, cfg.masterPort);
        const auth2 = await masterClient.httpInitToken(host, cfg.masterPort, appId, token1, version);
        if (auth2.return_code !== 0) throw new Error(`主控服务器认证失败: ${auth2.debug_message}`);
        const joinLobby = await masterClient.req(229, new Map());
        if (joinLobby.return_code !== 0) throw new Error(`加入大厅失败: ${joinLobby.debug_message}`);
        const create = await masterClient.req(227, map([[255, V.str(roomName)]]));
        if (create.return_code !== 0) throw new Error(`创建房间失败: ${create.debug_message}`);
        const gameToken = create.parameters.get(221).v;
        if (!create.parameters.get(230)) throw new Error('创建房间响应缺少地址');
        masterClient.close();
        await sleep(160);

        const gameClient = new UdpPhotonClient(`${label}-游戏`);
        clients.push(gameClient);
        await gameClient.connect(host, cfg.gamePort);
        const auth3 = await gameClient.httpInitToken(host, cfg.gamePort, appId, gameToken, version);
        if (auth3.return_code !== 0) throw new Error(`游戏服务器认证失败: ${auth3.debug_message}`);
        const join = await gameClient.req(226, map([[255, V.str(roomName)]]));
        if (join.return_code !== 0) throw new Error(`加入房间失败: ${join.debug_message}`);
        const actorNo = join.parameters.get(254).v;
        gameClient.send({
            kind: 'opreq',
            operation_code: 253,
            parameters: map([
                [244, V.u8(200)],
                [245, V.str(`UDP事件-${label}`)],
                [246, V.u8(1)]
            ])
        });
        const ev = await gameClient.waitEvent(200);
        if (!ev.parameters.get(245) || ev.parameters.get(245).v !== `UDP事件-${label}`) throw new Error('UDP 事件数据不匹配');
        const props = new Hashtable();
        props.set(V.str('udpKey'), V.str(label));
        const setp = await gameClient.req(252, map([
            [251, V.ht(props)],
            [250, V.bool(true)],
            [254, V.i32(actorNo)]
        ]));
        if (setp.return_code !== 0) throw new Error(`设置属性失败: ${setp.debug_message}`);
        console.log(`[UDP测试] ${label} 通过，协议=${version}，房间=${roomName}，角色编号=${actorNo}`);
        gameClient.close();
        await sleep(120);
    } finally {
        for (const c of clients) c.close();
    }
}

async function main() {
    const args = process.argv.slice(2);
    const noServer = args.includes('--no-server');
    const configArg = args.find(a => !a.startsWith('--'));
    const configPath = configArg ? path.resolve(configArg) : path.join(__dirname, 'config.yml');
    const cfg = {
        host: process.env.LUXON_HOST || '127.0.0.1',
        namePort: Number(process.env.LUXON_NAME_PORT || 5058),
        masterPort: Number(process.env.LUXON_MASTER_PORT || 5055),
        gamePort: Number(process.env.LUXON_GAME_PORT || 5056),
        appId: process.env.LUXON_APP_ID || 'test-app',
        appVersion: process.env.LUXON_APP_VERSION || '1.0'
    };
    let manager = null;
    try {
        if (!noServer) {
            manager = new ServerManager(configPath);
            manager.run();
            await sleep(300);
        }
        await runUdpFlow(cfg, 'PUN2-V18', '1.8');
        await runUdpFlow(cfg, 'PUN1-V16', '1.6');
        console.log('[UDP测试] UDP PUN/PUN2 兼容测试全部通过');
    } catch (e) {
        console.error('[UDP测试] 失败:', e && e.stack ? e.stack : e);
        process.exitCode = 1;
    } finally {
        if (manager) {
            manager.stop();
            await sleep(100);
        }
    }
}

main().then(() => {
    setTimeout(() => process.exit(process.exitCode || 0), 100);
});
