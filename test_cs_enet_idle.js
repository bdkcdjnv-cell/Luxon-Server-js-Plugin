const dgram = require('dgram');
const fs = require('fs');
const path = require('path');
const { V, GpBinaryV18 } = require('./src/ser');
const { OpCodes, DictKeyCodes } = require('./src/server/codes');
const { ServerManager, parseConfigContent } = require('./src/server/server_manager');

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

const CT = { ACK: 1, CONNECT: 2, VERIFY: 3, DISCONNECT: 4, PING: 5, SEND_RELIABLE: 6, SEND_UNRELIABLE: 7, FRAGMENT: 8, EG_SERVER_TIME: 12 };

function serializeCommand(cmd) {
    let fieldLen = 0;
    if (cmd.type === CT.ACK || cmd.type === 16) fieldLen = 8;
    else if (cmd.type === CT.SEND_UNRELIABLE || cmd.type === 11) fieldLen = 4;
    else if (cmd.type === CT.FRAGMENT || cmd.type === 15) fieldLen = 20;
    const payload = cmd.payload || Buffer.alloc(0);
    const len = 12 + fieldLen + payload.length;
    const buf = Buffer.alloc(len);
    buf[0] = cmd.type;
    buf[1] = cmd.channel;
    buf[2] = cmd.flags;
    buf[3] = cmd.reserved === undefined ? 4 : cmd.reserved;
    buf.writeUInt32BE(len, 4);
    buf.writeUInt32BE(cmd.seq >>> 0, 8);
    let off = 12;
    if (cmd.type === CT.ACK || cmd.type === 16) {
        buf.writeUInt32BE(cmd.ackSeq >>> 0, off);
        buf.writeUInt32BE(cmd.ackSentTime >>> 0, off + 4);
        off += 8;
    } else if (cmd.type === CT.SEND_UNRELIABLE || cmd.type === 11) {
        buf.writeUInt32BE(cmd.unreliableSeq >>> 0, off);
        off += 4;
    } else if (cmd.type === CT.FRAGMENT || cmd.type === 15) {
        buf.writeUInt32BE(cmd.startSeq >>> 0, off);
        buf.writeUInt32BE(cmd.fragCount >>> 0, off + 4);
        buf.writeUInt32BE(cmd.fragNumber >>> 0, off + 8);
        buf.writeUInt32BE(cmd.totalLen >>> 0, off + 12);
        buf.writeUInt32BE(cmd.fragOffset >>> 0, off + 16);
        off += 20;
    }
    if (payload.length) payload.copy(buf, off);
    return buf;
}

function parsePacket(buf) {
    if (buf.length < 12) return null;
    const hdr = {
        peerId: buf.readInt16BE(0),
        type: buf[2],
        count: buf[3],
        sentTime: buf.readInt32BE(4),
        challenge: buf.readUInt32BE(8)
    };
    let off = 12;
    if (hdr.type === 204) off += 4;
    const cmds = [];
    for (let i = 0; i < hdr.count; i++) {
        if (off + 12 > buf.length) return null;
        const type = buf[off];
        const channel = buf[off + 1];
        const flags = buf[off + 2];
        const reserved = buf[off + 3];
        const len = buf.readUInt32BE(off + 4);
        const seq = buf.readUInt32BE(off + 8);
        if (len < 12 || off + len > buf.length) return null;
        const cmd = { type, channel, flags, reserved, len, seq };
        let p = off + 12;
        const end = off + len;
        if (type === CT.ACK || type === 16) {
            if (p + 8 > end) return null;
            cmd.ackSeq = buf.readUInt32BE(p);
            cmd.ackSentTime = buf.readUInt32BE(p + 4);
            p += 8;
        } else if (type === CT.SEND_UNRELIABLE || type === 11) {
            if (p + 4 > end) return null;
            cmd.unreliableSeq = buf.readUInt32BE(p);
            p += 4;
        } else if (type === CT.FRAGMENT || type === 15) {
            if (p + 20 > end) return null;
            cmd.startSeq = buf.readUInt32BE(p);
            cmd.fragCount = buf.readUInt32BE(p + 4);
            cmd.fragNumber = buf.readUInt32BE(p + 8);
            cmd.totalLen = buf.readUInt32BE(p + 12);
            cmd.fragOffset = buf.readUInt32BE(p + 16);
            p += 20;
        }
        cmd.payload = Buffer.from(buf.subarray(p, end));
        cmds.push(cmd);
        off = end;
    }
    return { hdr, cmds };
}

class CsEnetClient {
    constructor(name) {
        this.name = name;
        this.protocol = new GpBinaryV18();
        this.sock = dgram.createSocket('udp4');
        this.sock.setMaxListeners(100);
        this.remote = null;
        this.state = 'disconnected';
        this.peerId = -1;
        this.challenge = Math.floor(Math.random() * 0x7fffffff);
        this.startTime = 0;
        this.timeInt = 0;
        this.timeoutInt = 0;
        this.timeLastAckReceive = 0;
        this.rtt = 200;
        this.rttVar = 5;
        this.sentReliable = [];
        this.outgoingAcks = [];
        this.outgoingReliable = new Map([[0, []], [1, []], [255, []]]);
        this.nextSeq = new Map([[0, 0], [1, 0], [255, 0]]);
        this.waiters = new Map();
        this.events = [];
        this.serverPings = 0;
        this.clientPings = 0;
        this.timeoutError = null;
        this.closed = false;
        this.lastRecvAt = 0;
        this.connectResolve = null;
        this.connectReject = null;
        this.sock.on('message', (msg) => this.onDatagram(msg));
        this.timer = setInterval(() => this.tick(), 2);
    }

    onDatagram(buf) {
        const pkt = parsePacket(buf);
        if (!pkt) return;
        if (pkt.hdr.challenge !== (this.challenge >>> 0)) return;
        this.timeInt = Date.now() - this.startTime;
        this.lastRecvAt = Date.now();
        for (const cmd of pkt.cmds) {
            if (cmd.type !== CT.ACK) {
                this.execute(cmd, pkt.hdr);
            } else {
                this.execute(cmd, pkt.hdr);
            }
            if ((cmd.flags & 1) !== 0) {
                this.outgoingAcks.push({
                    type: CT.ACK,
                    channel: cmd.channel,
                    flags: 0,
                    reserved: 4,
                    seq: 0,
                    ackSeq: cmd.seq,
                    ackSentTime: pkt.hdr.sentTime >>> 0,
                    payload: Buffer.alloc(0)
                });
            }
        }
    }

    execute(cmd, hdr) {
        if (cmd.type === CT.ACK) {
            this.timeLastAckReceive = this.timeInt;
            let lastRtt = this.timeInt - (cmd.ackSentTime | 0);
            if (lastRtt < 0 || lastRtt > this.rtt * 4) lastRtt = this.rtt * 4;
            const idx = this.sentReliable.findIndex(s => s.seq === cmd.ackSeq && s.channel === cmd.channel);
            if (idx >= 0) {
                const sent = this.sentReliable.splice(idx, 1)[0];
                if (this.sentReliable.length > 0) this.timeoutInt = this.timeInt + 25;
                if (sent.type === CT.CONNECT) this.rtt = lastRtt;
                else this.updateRtt(lastRtt);
                if (sent.type === CT.EG_SERVER_TIME && sent.onAck) sent.onAck();
            }
            return;
        }
        if (cmd.type === CT.VERIFY) {
            if (this.state === 'connecting') {
                if (cmd.payload.length >= 2) this.peerId = cmd.payload.readInt16BE(0);
                this.state = 'connected';
                if (this.connectResolve) {
                    const r = this.connectResolve;
                    this.connectResolve = null;
                    r();
                }
            }
            return;
        }
        if (cmd.type === CT.DISCONNECT) {
            this.state = 'disconnected';
            if (this.connectReject) {
                const r = this.connectReject;
                this.connectReject = null;
                r(new Error('服务器发送断开'));
            }
            return;
        }
        if (cmd.type === CT.PING) {
            this.serverPings++;
            return;
        }
        if (cmd.type === CT.SEND_RELIABLE || cmd.type === CT.SEND_UNRELIABLE) {
            let msg;
            try {
                msg = this.protocol.deserialize(cmd.payload);
            } catch (e) {
                return;
            }
            if (msg.kind === 'initresp') {
                const arr = this.waiters.get('initresp');
                if (arr && arr.length) arr.shift()(msg);
            } else if (msg.kind === 'opresp' || msg.kind === 'internal_resp') {
                const arr = this.waiters.get(msg.operation_code);
                if (arr && arr.length) arr.shift()(msg);
            } else if (msg.kind === 'event') {
                this.events.push(msg);
            }
        }
    }

    updateRtt(lastRtt) {
        if (lastRtt < 0) return;
        this.rttVar -= Math.trunc(this.rttVar / 4);
        if (lastRtt >= this.rtt) {
            this.rtt += Math.trunc((lastRtt - this.rtt) / 8);
            this.rttVar += Math.trunc((lastRtt - this.rtt) / 4);
        } else {
            this.rtt += Math.trunc((lastRtt - this.rtt) / 8);
            this.rttVar -= Math.trunc((lastRtt - this.rtt) / 4);
        }
    }

    queueReliable(type, channel, payload, onAck) {
        if (!this.outgoingReliable.has(channel)) {
            this.outgoingReliable.set(channel, []);
            this.nextSeq.set(channel, 0);
        }
        const seq = (this.nextSeq.get(channel) || 0) + 1;
        this.nextSeq.set(channel, seq);
        let flags = 1;
        if (type === CT.PING || type === CT.CONNECT || type === CT.EG_SERVER_TIME || type === CT.SEND_RELIABLE) flags = 1;
        this.outgoingReliable.get(channel).push({
            type,
            channel,
            flags,
            reserved: 4,
            seq,
            payload: payload || Buffer.alloc(0),
            sentTime: 0,
            sentCount: 0,
            roundTripTimeout: 0,
            timeoutTime: 0,
            onAck
        });
    }

    hasOutgoingReliable() {
        for (const q of this.outgoingReliable.values()) if (q.length > 0) return true;
        return false;
    }

    tick() {
        if (this.closed || this.state === 'disconnected' && !this.outgoingReliable.get(255).length && this.sentReliable.length === 0) return;
        this.timeInt = Date.now() - this.startTime;
        if (this.timeoutError) return;
        if (this.timeInt > this.timeoutInt && this.sentReliable.length > 0) {
            const keep = [];
            const resend = [];
            for (const s of this.sentReliable) {
                if (s.roundTripTimeout !== 0 && this.timeInt - s.sentTime > s.roundTripTimeout) {
                    if (s.sentCount > 7 || this.timeInt > s.timeoutTime) {
                        this.timeoutError = new Error(`客户端超时: type=${s.type} channel=${s.channel} seq=${s.seq} sentCount=${s.sentCount} lastAckAgo=${this.timeInt - this.timeLastAckReceive}`);
                        if (this.connectReject) {
                            const r = this.connectReject;
                            this.connectReject = null;
                            r(this.timeoutError);
                        }
                        return;
                    }
                    resend.push(s);
                } else {
                    keep.push(s);
                }
            }
            this.sentReliable = keep;
            for (const s of resend) this.outgoingReliable.get(s.channel).push(s);
            if (this.sentReliable.length > 0) this.timeoutInt = this.timeInt + 25;
            else this.timeoutInt = 0;
        }
        if (this.state === 'connected' && this.timeInt - this.timeLastAckReceive > 1000 && this.sentReliable.length === 0 && !this.hasOutgoingReliable()) {
            this.clientPings++;
            this.queueReliable(CT.PING, 255, Buffer.alloc(0));
        }
        let loops = 0;
        while (loops++ < 32) {
            const pieces = [];
            let size = 12;
            while (this.outgoingAcks.length > 0) {
                const ackBuf = serializeCommand(this.outgoingAcks[0]);
                if (size + ackBuf.length > 1200) break;
                pieces.push(ackBuf);
                size += ackBuf.length;
                this.outgoingAcks.shift();
            }
            let any = pieces.length > 0;
            const order = [255, 0, 1];
            for (const ch of order) {
                const q = this.outgoingReliable.get(ch);
                if (!q) continue;
                while (q.length > 0) {
                    const cmd = q[0];
                    const buf = serializeCommand(cmd);
                    if (size + buf.length > 1200) break;
                    q.shift();
                    pieces.push(buf);
                    size += buf.length;
                    any = true;
                    cmd.sentTime = this.timeInt;
                    cmd.sentCount++;
                    if (cmd.roundTripTimeout === 0) {
                        cmd.roundTripTimeout = this.rtt + 4 * this.rttVar;
                        cmd.timeoutTime = this.timeInt + 10000;
                    } else if (cmd.sentCount > 1) {
                        cmd.roundTripTimeout *= 2;
                    }
                    if (this.sentReliable.length === 0) {
                        const t = cmd.sentTime + cmd.roundTripTimeout;
                        if (this.timeoutInt === 0 || t < this.timeoutInt) this.timeoutInt = t;
                    }
                    this.sentReliable.push(cmd);
                }
            }
            if (!any) break;
            const header = Buffer.alloc(12);
            header.writeInt16BE(this.peerId, 0);
            header[2] = 0;
            header[3] = pieces.length;
            header.writeInt32BE(this.timeInt | 0, 4);
            header.writeUInt32BE(this.challenge >>> 0, 8);
            const packet = Buffer.concat([header, ...pieces]);
            try {
                this.sock.send(packet, this.remote.port, this.remote.address);
            } catch (e) {}
            if (pieces.length === 0) break;
            const more = this.outgoingAcks.length > 0 || this.hasOutgoingReliable();
            if (!more) break;
        }
    }

    connect(host, port) {
        this.remote = { address: host, port };
        this.startTime = Date.now();
        this.timeInt = 0;
        this.timeoutInt = 0;
        this.timeLastAckReceive = 0;
        this.challenge = Math.floor(Math.random() * 0x7fffffff);
        this.peerId = -1;
        this.state = 'connecting';
        const payload = Buffer.alloc(32);
        payload.writeUInt16BE(1200, 2);
        payload[6] = 128;
        payload[11] = 2;
        payload[22] = 19;
        payload[23] = 136;
        payload[27] = 2;
        payload[31] = 2;
        this.queueReliable(CT.CONNECT, 255, payload);
        return new Promise((resolve, reject) => {
            this.connectResolve = resolve;
            this.connectReject = reject;
            setTimeout(() => {
                if (this.state !== 'connected') reject(new Error('ENet 连接超时'));
            }, 4000);
            this.tick();
        }).then(() => this.queueFetchTimestamp());
    }

    queueFetchTimestamp() {
        this.queueReliable(CT.EG_SERVER_TIME, 255, Buffer.alloc(0));
    }

    sendPhoton(msg) {
        const payload = this.protocol.serialize(msg, false);
        this.queueReliable(CT.SEND_RELIABLE, 0, payload);
    }

    sendRawPayload(payload) {
        this.queueReliable(CT.SEND_RELIABLE, 0, payload);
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
                    const i = list.indexOf(wrapped);
                    if (i >= 0) list.splice(i, 1);
                }
                reject(new Error(`等待响应超时 key=${key}`));
            }, timeoutMs);
            arr.push(wrapped);
            this.waiters.set(key, arr);
        });
    }

    async init(appId) {
        const p = this.waitResponse('initresp');
        this.sendPhoton({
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
        });
        await p;
    }

    async req(op, params) {
        const p = this.waitResponse(op);
        this.sendPhoton({ kind: 'opreq', operation_code: op, parameters: params || new Map(), encrypted: false });
        return p;
    }

    async httpInitToken(host, port, appId, token) {
        this.protocol = new GpBinaryV18();
        const initP = this.waitResponse('initresp');
        const authP = this.waitResponse(OpCodes.Auth.AuthenticateOnce);
        const tokenBytes = Buffer.from(token, 'utf8');
        const body = Buffer.concat([Buffer.from([0x00, tokenBytes.length & 0xff]), tokenBytes]);
        const reqText = `POST /?init&app=${encodeURIComponent(appId)}&clientversion=4.1.6.8&protocol=GpBinaryV18&sid=30 HTTP/1.1\r\nHost: ${host}:${port}\r\nContent-Length: ${body.length}\r\n\r\n`;
        const payload = Buffer.concat([Buffer.from(reqText, 'latin1'), body]);
        this.sendRawPayload(payload);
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
                    reject(new Error(`等待事件超时 code=${code}`));
                }
            }, 10);
        });
    }

    close(graceful = true) {
        if (this.closed) return;
        if (graceful && this.state === 'connected') {
            this.queueReliable(CT.DISCONNECT, 255, Buffer.alloc(0));
            this.tick();
            this.closed = true;
            clearInterval(this.timer);
            setTimeout(() => {
                try { this.sock.close(); } catch (e) {}
            }, 30);
            return;
        }
        this.closed = true;
        clearInterval(this.timer);
        try { this.sock.close(); } catch (e) {}
    }
}

async function main() {
    const idleSeconds = Number(process.env.LUXON_IDLE_SECONDS || 15);
    const cfg = {
        host: process.env.LUXON_HOST || '127.0.0.1',
        namePort: Number(process.env.LUXON_NAME_PORT || 5058),
        masterPort: Number(process.env.LUXON_MASTER_PORT || 5055),
        gamePort: Number(process.env.LUXON_GAME_PORT || 5056),
        appId: 'cs-idle-test-app',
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
        const name = new CsEnetClient('name');
        clients.push(name);
        await name.connect(cfg.host, cfg.namePort);
        await name.init(cfg.appId);
        const auth = await name.req(OpCodes.Auth.Authenticate, map([
            [DictKeyCodes.LoadBalancing.ApplicationId, V.str(cfg.appId)],
            [DictKeyCodes.LoadBalancing.AppVersion, V.str(cfg.appVersion)],
            [DictKeyCodes.LoadBalancing.UserId, V.str('cs-idle-user')]
        ]));
        assert(auth.return_code === 0, '名称服务器认证');
        const token = auth.parameters.get(DictKeyCodes.LoadBalancing.Token).v;
        name.close();
        await sleep(180);

        const master = new CsEnetClient('master');
        clients.push(master);
        await master.connect(cfg.host, cfg.masterPort);
        const masterAuth = await master.httpInitToken(cfg.host, cfg.masterPort, cfg.appId, token);
        assert(masterAuth.return_code === 0, '主控服务器认证');
        assert((await master.req(OpCodes.Lobby.JoinLobby, new Map())).return_code === 0, '加入大厅');
        console.log(`[C#风格客户端] 大厅保持连接 ${idleSeconds} 秒...`);
        await sleep(idleSeconds * 1000);
        assert(!master.timeoutError, '大厅空闲未超时: ' + (master.timeoutError && master.timeoutError.message));
        assert(master.state === 'connected', '大厅空闲后连接仍连接');
        assert(master.serverPings > 0, '收到服务端 Ping');
        assert(master.clientPings > 0, '客户端发送 Ping');
        const create = await master.req(OpCodes.Matchmaking.CreateGame, map([[DictKeyCodes.GameAndActor.GameId, V.str('cs-idle-room')]]));
        assert(create.return_code === 0, '空闲后创建房间');
        const gameToken = create.parameters.get(DictKeyCodes.LoadBalancing.Token).v;
        master.close();
        await sleep(180);

        const game = new CsEnetClient('game');
        clients.push(game);
        await game.connect(cfg.host, cfg.gamePort);
        const gameAuth = await game.httpInitToken(cfg.host, cfg.gamePort, cfg.appId, gameToken);
        assert(gameAuth.return_code === 0, '游戏服务器认证');
        assert((await game.req(OpCodes.Matchmaking.JoinGame, map([[DictKeyCodes.GameAndActor.GameId, V.str('cs-idle-room')]]))).return_code === 0, '加入房间');
        console.log(`[C#风格客户端] 房间保持连接 ${idleSeconds} 秒...`);
        await sleep(idleSeconds * 1000);
        assert(!game.timeoutError, '房间空闲未超时: ' + (game.timeoutError && game.timeoutError.message));
        assert(game.state === 'connected', '房间空闲后连接仍连接');
        assert(game.serverPings > 0, '房间收到服务端 Ping');
        game.sendPhoton({
            kind: 'opreq',
            operation_code: OpCodes.Lite.RaiseEvent,
            parameters: map([
                [DictKeyCodes.RoutingAndEvents.Code, V.u8(200)],
                [DictKeyCodes.RoutingAndEvents.Data, V.str('cs-alive')],
                [DictKeyCodes.RoutingAndEvents.ReceiverGroup, V.u8(1)]
            ]),
            encrypted: false
        });
        const ev = await game.waitEvent(200);
        assert(ev.parameters.get(DictKeyCodes.RoutingAndEvents.Data).v === 'cs-alive', '空闲后事件仍可用');
        console.log('[C#风格客户端] UDP 长时间空闲连接测试通过');
        game.close();
        await sleep(150);
    } catch (e) {
        console.error('[C#风格客户端] 失败:', e && e.stack ? e.stack : e);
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
