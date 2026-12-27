const fs = require('fs');
const os = require('os');
const path = require('path');
const { EnetPeer, UdpSocket, ConnectionState, DeliveryMode } = require('./src/enet');
const { V, Hashtable, GpBinaryV18 } = require('./src/ser');
const { ServerManager, parseConfigContent } = require('./src/server/server_manager');
const { toJS } = require('./src/plugins/convert');
const { OpCodes, DictKeyCodes, ErrorCodes, EventCodes } = require('./src/server/codes');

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

function writeTestPlugins(dir) {
    fs.mkdirSync(dir, { recursive: true });
    const plugins = [
        {
            folder: '01-broken-syntax',
            manifest: { id: 'broken-syntax', name: '损坏语法插件', version: '1.0.0', description: '测试语法错误隔离' },
            entry: 'module.exports = {'
        },
        {
            folder: '02-broken-setup',
            manifest: { id: 'broken-setup', name: '损坏初始化插件', version: '1.0.0', description: '测试初始化失败隔离' },
            entry: "module.exports = { setup() { throw new Error('故意初始化失败'); } };"
        },
        {
            folder: '03-server-mod',
            manifest: { id: 'server-mod', name: '测试服务插件', version: '1.2.3', description: '插件测试用', author: '测试作者' },
            entry: `
const state = global.__luxonPluginTestState;
module.exports = {
    setup(api, context) {
        state.config = api.config;
        state.pluginMeta = {
            id: api.plugin.id,
            name: api.plugin.name,
            version: api.plugin.version,
            description: api.plugin.description,
            author: api.plugin.author,
            folder: api.plugin.folder,
            manifest: api.plugin.manifest,
            contextFolder: context.folder,
            contextManifest: context.manifest
        };
        state.messages = [];
        state.authCalls = [];
        state.customOps = 0;
        state.masterCreateHook = 0;
        state.masterJoinHook = 0;
        state.events = [];
        state.serverStarted = false;
        api.on('serverStarted', () => { state.serverStarted = true; state.events.push('serverStarted'); });
        api.on('peerConnected', () => { state.peerConnected = (state.peerConnected || 0) + 1; });
        api.on('peerDisconnected', () => { state.peerDisconnected = (state.peerDisconnected || 0) + 1; });
        api.on('peerAuthenticated', ctx => { state.authenticated.push(ctx.userId); });
        api.on('lobbyJoined', () => { state.lobbyJoined = (state.lobbyJoined || 0) + 1; });
        api.on('gameCreated', ctx => { state.gamesCreated.push(ctx.game.id); });
        api.on('gameRemoved', ctx => { state.gamesRemoved.push(ctx.game.id); });
        api.on('playerJoined', ctx => { state.playersJoined.push(ctx.game.id + ':' + ctx.player.actorId + ':' + ctx.player.userId); });
        api.on('playerLeft', () => { state.playersLeft = (state.playersLeft || 0) + 1; });
        api.on('message', ctx => { state.messages.push(ctx.message.kind); });
        api.on('masterCreateGame', ctx => { state.masterCreateHook++; if (ctx.gameId === 'alias-room') ctx.gameId = 'rewritten-room'; });
        api.on('masterJoinGame', ctx => { state.masterJoinHook++; });
        api.registerOperation(200, ctx => {
            state.customOps++;
            const data = ctx.request.get(api.codes.DictKeyCodes.RoutingAndEvents.Data);
            ctx.respond(0, {
                [api.codes.DictKeyCodes.RoutingAndEvents.Data]: { echo: data, plugin: api.plugin.id }
            });
        }, { server: 'NameServer' });
        api.on('operation', ctx => {
            if (ctx.handler.kind === 'NameServer' && ctx.request.operationCode === 201) {
                ctx.peer.sendOperationResponse(201, 0, {
                    [api.codes.DictKeyCodes.RoutingAndEvents.Data]: { stoppedByReturn: true }
                });
                return true;
            }
        });
        api.registerAuthProvider(5, async ctx => {
            state.authCalls.push({ uid: ctx.requestedUserId, params: ctx.parameters });
            await new Promise(resolve => setTimeout(resolve, 15));
            if (ctx.parameters === 'deny') return { ok: false, message: '演示拒绝' };
            return { ok: true, userId: 'auth-' + ctx.requestedUserId };
        });
        api.setDefaultAppSettings({ auth_mode: 2 });
        api.on('serverStopped', () => { state.events.push('serverStopped'); });
    },
    async onUnload() { await new Promise(resolve => setTimeout(resolve, 5)); state.unloaded = true; }
};
`
        },
        {
            folder: '04-room-mod',
            manifest: { id: 'room-mod', name: '测试房间插件', version: '1.0.0', description: '房间插件测试用' },
            entry: `
const state = global.__luxonPluginTestState;
module.exports = {
    setup(api) {
        api.registerGamePlugin('test-room', {
            onAttach(ctx) { state.room.attach.push(ctx.game.id); },
            onCreateGame(ctx) {
                state.room.create.push(ctx.game.id + ':' + ctx.creator.userId + ':' + ctx.isJoin + ':' + ctx.createIfNotExist);
                ctx.game.setProperty('pluginRoomProp', 'yes', { broadcast: false });
            },
            beforeJoin(ctx) { state.room.beforeJoin.push(ctx.game.id + ':' + ctx.joiner.userId); },
            onJoinGame(ctx) {
                state.room.join.push(ctx.game.id + ':' + ctx.joiner.userId + ':' + ctx.joiner.actorId);
                if (ctx.joiner.userId === 'auth-blockjoin') return 'fail';
                ctx.publishUserId = false;
                ctx.broadcastActorProps = true;
                ctx.joiner.setProperty('pluginTag', 'joined', { broadcast: false });
            },
            onLeave(ctx) { state.room.leave.push(ctx.game.id + ':' + ctx.leaver.actorId); },
            onRaiseEvent(ctx) {
                state.room.raise.push(ctx.event.code + ':' + ctx.event.senderActorId);
                state.room.actorProps = ctx.raiser.getProperty('pluginTag');
                state.room.userIdProp = ctx.raiser.getProperty(api.codes.ActorProps.UserId);
                state.room.gameProp = ctx.game.getProperty('pluginRoomProp');
                if (ctx.event.code === 215) {
                    ctx.game.sendEventTo(ctx.raiser.actorId, 216, { fromGame: true });
                    return 'cancel';
                }
                if (ctx.event.code === 210) {
                    const old = ctx.event.getData();
                    ctx.event.code = 211;
                    ctx.event.setData({ original: old, modified: true });
                } else if (ctx.event.code === 212) {
                    return 'cancel';
                } else if (ctx.event.code === 213) {
                    return 'fail';
                }
            },
            beforeSetProperties(ctx) {
                state.room.beforeProps++;
                if (ctx.update.has('blocked')) return 'fail';
                if (ctx.update.has('rewrite')) {
                    const value = ctx.update.get('rewrite');
                    ctx.update.delete('rewrite');
                    ctx.update.set('rewritten', value);
                }
            },
            onSetProperties() { state.room.afterProps++; },
            beforeCloseGame(ctx) { state.room.beforeClose.push(ctx.game.id); },
            onCloseGame(ctx) { state.room.close.push(ctx.game.id); }
        });
    }
};
`
        },
        {
            folder: '05-auto-mod',
            manifest: { id: 'auto-mod', name: '测试自动房间插件', version: '1.0.0', description: '自动附加测试用' },
            entry: `
const state = global.__luxonPluginTestState;
module.exports = {
    setup(api) {
        api.registerGamePlugin('test-auto', {
            autoAttach: true,
            onAttach(ctx) { state.auto.attach.push(ctx.game.id); },
            onCreateGame(ctx) { state.auto.create.push(ctx.game.id); },
            onRaiseEvent(ctx) {
                state.auto.raise.push(ctx.event.code);
                if (ctx.event.code === 214) ctx.event.setData('auto-modified');
            },
            onLeave(ctx) { state.auto.leave.push(ctx.game.id); },
            beforeCloseGame(ctx) { state.auto.beforeClose.push(ctx.game.id); },
            onCloseGame(ctx) { state.auto.close.push(ctx.game.id); }
        });
    }
};
`
        },
        {
            folder: '06-disabled-mod',
            manifest: { id: 'disabled-mod', name: '禁用测试插件', version: '1.0.0', description: '禁用列表测试用' },
            entry: "module.exports = { setup() { global.__luxonPluginTestState.disabledLoaded = true; } };"
        },
        {
            folder: '07-dependent-mod',
            manifest: { id: 'dependent-mod', name: '依赖测试插件', version: '1.0.0', description: '依赖排序测试用', requires: ['server-mod'] },
            entry: "module.exports = { setup() { global.__luxonPluginTestState.dependentLoaded = true; } };"
        },
        {
            folder: '08-missing-dep-mod',
            manifest: { id: 'missing-dep-mod', name: '缺少依赖测试插件', version: '1.0.0', description: '缺少依赖隔离测试用', requires: ['not-exist-mod'] },
            entry: "module.exports = { setup() { global.__luxonPluginTestState.missingDepLoaded = true; } };"
        },
        {
            folder: '09-folder-mod',
            manifest: { id: 'folder-mod', name: '目录结构测试插件', version: '1.0.0', description: '入口和辅助文件目录测试', main: 'entry/main.js' },
            entry: "const message = require('../lib/message');\nmodule.exports = { setup() { global.__luxonPluginTestState.folderLoaded = true; global.__luxonPluginTestState.folderMessage = message; } };",
            extraFiles: {
                'entry/main.js': "const message = require('../lib/message');\nmodule.exports = { setup() { global.__luxonPluginTestState.folderLoaded = true; global.__luxonPluginTestState.folderMessage = message; } };",
                'lib/message.js': "module.exports = 'folder-ok';\n"
            }
        },
        {
            folder: '10-esm-mod',
            manifest: { id: 'esm-mod', name: 'ESM 测试插件', version: '2.0.0', description: 'ESM 入口测试', main: 'index.mjs' },
            entry: "export default { setup() { global.__luxonPluginTestState.esmLoaded = true; } };\n"
        },
        {
            folder: '12-no-manifest',
            entry: "module.exports = { setup() { global.__luxonPluginTestState.noManifestLoaded = true; } };"
        }
    ];
    for (const plugin of plugins) {
        const folder = path.join(dir, plugin.folder);
        fs.mkdirSync(folder, { recursive: true });
        if (plugin.manifest) {
            fs.writeFileSync(path.join(folder, 'plugin.json'), JSON.stringify(plugin.manifest, null, 2) + '\n', 'utf8');
        }
        const main = plugin.manifest && plugin.manifest.main ? plugin.manifest.main : 'index.js';
        if (plugin.extraFiles) {
            for (const [relative, content] of Object.entries(plugin.extraFiles)) {
                const full = path.join(folder, relative);
                fs.mkdirSync(path.dirname(full), { recursive: true });
                fs.writeFileSync(full, content, 'utf8');
            }
        } else if (plugin.entry !== undefined) {
            const full = path.join(folder, main);
            fs.mkdirSync(path.dirname(full), { recursive: true });
            fs.writeFileSync(full, plugin.entry, 'utf8');
        }
    }
    fs.writeFileSync(path.join(dir, '11-loose-root.js'), "module.exports = { setup() { global.__luxonPluginTestState.looseLoaded = true; } };\n", 'utf8');
}
function authParams(appId, appVersion, userId, authType, parameters) {
    const p = map([
        [DictKeyCodes.LoadBalancing.ApplicationId, V.str(appId)],
        [DictKeyCodes.LoadBalancing.AppVersion, V.str(appVersion)],
        [DictKeyCodes.LoadBalancing.UserId, V.str(userId)]
    ]);
    if (authType !== undefined) p.set(DictKeyCodes.AuthAndLobby.ClientAuthenticationType, V.u8(authType));
    if (parameters !== undefined) p.set(DictKeyCodes.AuthAndLobby.ClientAuthenticationParameters, V.str(parameters));
    return p;
}

async function authNameUser(cfg, userId, parameters) {
    const c = new UdpPhotonClient('auth-' + userId);
    await c.connect(cfg.host, cfg.namePort);
    await c.init(cfg.appId);
    const resp = await c.req(OpCodes.Auth.Authenticate, authParams(cfg.appId, cfg.appVersion, userId, 5, parameters));
    c.close();
    await sleep(130);
    return resp;
}

async function main() {
    const tempDir = path.join(os.tmpdir(), 'luxon-plugin-test-' + process.pid);
    fs.rmSync(tempDir, { recursive: true, force: true });
    writeTestPlugins(tempDir);
    const state = {
        authCalls: [], events: [], authenticated: [], gamesCreated: [], gamesRemoved: [],
        playersJoined: [], messages: [],
        room: { attach: [], create: [], beforeJoin: [], join: [], leave: [], raise: [], beforeProps: 0, afterProps: 0, beforeClose: [], close: [] },
        auto: { attach: [], create: [], raise: [], leave: [], beforeClose: [], close: [] }
    };
    global.__luxonPluginTestState = state;
    const cfg = {
        host: process.env.LUXON_HOST || '127.0.0.1',
        namePort: Number(process.env.LUXON_NAME_PORT || 5058),
        masterPort: Number(process.env.LUXON_MASTER_PORT || 5055),
        gamePort: Number(process.env.LUXON_GAME_PORT || 5056),
        appId: 'plugin-test-app',
        appVersion: '1.0'
    };
    const base = parseConfigContent(fs.readFileSync(path.join(__dirname, 'config.yml'), 'utf8'));
    base.no_banner = true;
    base.plugins = {
        enabled: true,
        directory: tempDir,
        disable: ['disabled-mod'],
        config: { 'server-mod': { greeting: '你好' } }
    };
    let manager = null;
    const clients = [];
    try {
        manager = new ServerManager(base);
        await manager.plugin_manager.initialize();
        manager.run();
        await sleep(250);
        assert(state.serverStarted === true, 'serverStarted 事件');
        assert(state.config && state.config.greeting === '你好', '插件配置读取');
        assert(state.pluginMeta && state.pluginMeta.id === 'server-mod', '插件配置文件 id 读取');
        assert(state.pluginMeta.name === '测试服务插件', '插件配置文件名称读取');
        assert(state.pluginMeta.version === '1.2.3', '插件配置文件版本读取');
        assert(state.pluginMeta.description === '插件测试用', '插件配置文件介绍读取');
        assert(state.pluginMeta.author === '测试作者', '插件配置文件作者读取');
        assert(state.pluginMeta.folder.endsWith('03-server-mod'), '插件入口目录信息');
        assert(state.pluginMeta.manifest && state.pluginMeta.manifest.id === 'server-mod', 'api.plugin.manifest 可用');
        assert(state.pluginMeta.contextFolder && state.pluginMeta.contextManifest, '插件上下文包含目录与配置');
        assert(state.disabledLoaded === undefined, '禁用插件不应加载');
        assert(state.looseLoaded === undefined, '插件根目录散落文件不应加载');
        assert(state.noManifestLoaded === undefined, '缺少 plugin.json 的目录不应加载');
        assert(state.folderMessage === 'folder-ok', '插件目录内辅助文件和子目录可正常引用');
        assert(manager.plugin_manager.loaded.some(p => p.id === 'server-mod'), 'server-mod 已加载');
        assert(manager.plugin_manager.loaded.some(p => p.id === 'room-mod'), 'room-mod 已加载');
        assert(manager.plugin_manager.loaded.some(p => p.id === 'auto-mod'), 'auto-mod 已加载');
        assert(manager.plugin_manager.loaded.some(p => p.id === 'folder-mod'), '目录插件已加载');
        assert(manager.plugin_manager.loaded.some(p => p.id === 'dependent-mod'), '依赖插件已加载');
        assert(state.dependentLoaded === true, '依赖插件 setup 执行');
        assert(state.folderLoaded === true, '目录插件 setup 执行');
        assert(manager.plugin_manager.loaded.some(p => p.id === 'esm-mod'), 'ESM 插件已加载');
        assert(state.esmLoaded === true, 'ESM 插件 setup 执行');
        assert(state.missingDepLoaded === undefined, '缺少依赖插件不应加载');
        assert(manager.plugin_manager.failed.length >= 4, '损坏、缺少依赖和缺少配置插件应被隔离');

        const c0 = new UdpPhotonClient('custom-op');
        clients.push(c0);
        await c0.connect(cfg.host, cfg.namePort);
        await c0.init(cfg.appId);
        const op = await c0.req(200, map([[DictKeyCodes.RoutingAndEvents.Data, V.str('ping')]]));
        assert(op.return_code === 0, '自定义操作响应码');
        const opData = op.parameters.get(DictKeyCodes.RoutingAndEvents.Data);
        assert(opData && opData.t === 'ht', '自定义操作响应数据类型');
        assert(toJS(opData.v.get(V.str('echo'))) === 'ping', '自定义操作回显');
        assert(toJS(opData.v.get(V.str('plugin'))) === 'server-mod', '自定义操作插件标识');
        assert(state.customOps === 1, '自定义操作计数');
        const op201 = await c0.req(201, map([[DictKeyCodes.RoutingAndEvents.Data, V.str('x')]]));
        assert(op201.return_code === 0, '操作钩子返回 true 应停止内置处理');
        const op201Data = op201.parameters.get(DictKeyCodes.RoutingAndEvents.Data);
        assert(op201Data && op201Data.t === 'ht' && toJS(op201Data.v.get(V.str('stoppedByReturn'))) === true, '操作钩子直接响应');
        c0.close();
        await sleep(80);

        const cAnon = new UdpPhotonClient('anon');
        clients.push(cAnon);
        await cAnon.connect(cfg.host, cfg.namePort);
        await cAnon.init(cfg.appId);
        const anonResp = await cAnon.req(OpCodes.Auth.Authenticate, map([
            [DictKeyCodes.LoadBalancing.ApplicationId, V.str(cfg.appId)],
            [DictKeyCodes.LoadBalancing.AppVersion, V.str(cfg.appVersion)],
            [DictKeyCodes.LoadBalancing.UserId, V.str('anon')]
        ]));
        assert(anonResp.return_code !== 0, '严格认证模式应拒绝匿名');
        assert(String(anonResp.debug_message || '').includes('不允许匿名认证'), '匿名拒绝消息');
        cAnon.close();
        await sleep(80);

        const denyResp = await authNameUser(cfg, 'bob', 'deny');
        assert(denyResp.return_code !== 0, '认证插件拒绝响应码');
        assert(denyResp.debug_message === '演示拒绝', '认证插件拒绝消息');
        assert(state.authCalls.some(c => c.uid === 'bob' && c.params === 'deny'), '认证插件收到参数');

        const aliceResp = await authNameUser(cfg, 'alice', 'ok');
        assert(aliceResp.return_code === 0, '认证插件成功');
        assert(aliceResp.parameters.get(DictKeyCodes.LoadBalancing.UserId).v === 'auth-alice', '认证插件返回用户 ID');
        const tokenAlice = aliceResp.parameters.get(DictKeyCodes.LoadBalancing.Token).v;
        assert(typeof tokenAlice === 'string' && tokenAlice.length > 0, '名称服务器令牌');
        await sleep(60);
        assert(state.authenticated.includes('auth-alice'), 'peerAuthenticated 事件');

        const master = new UdpPhotonClient('master');
        clients.push(master);
        await master.connect(cfg.host, cfg.masterPort);
        const masterAuth = await master.httpInitToken(cfg.host, cfg.masterPort, cfg.appId, tokenAlice);
        assert(masterAuth.return_code === 0, '主控服务器令牌认证');
        assert((await master.req(OpCodes.Lobby.JoinLobby, new Map())).return_code === 0, '加入大厅');
        const createResp = await master.req(OpCodes.Matchmaking.CreateGame, map([[DictKeyCodes.GameAndActor.GameId, V.str('alias-room')]]));
        assert(createResp.return_code === 0, '创建房间');
        assert(createResp.parameters.get(DictKeyCodes.GameAndActor.GameId).v === 'rewritten-room', '建房钩子改写房间 ID');
        const gameTokenAlice = createResp.parameters.get(DictKeyCodes.LoadBalancing.Token).v;
        assert(state.masterCreateHook >= 1, 'masterCreateGame 钩子计数');
        master.close();
        await sleep(180);
        assert(state.gamesCreated.includes('rewritten-room'), 'gameCreated 事件');
        assert(state.lobbyJoined >= 1, 'lobbyJoined 事件');

        const game1 = new UdpPhotonClient('game-alice');
        clients.push(game1);
        await game1.connect(cfg.host, cfg.gamePort);
        const gameAuth1 = await game1.httpInitToken(cfg.host, cfg.gamePort, cfg.appId, gameTokenAlice);
        assert(gameAuth1.return_code === 0, '游戏服务器认证');
        const joinResp = await game1.req(OpCodes.Matchmaking.JoinGame, map([
            [DictKeyCodes.GameAndActor.GameId, V.str('rewritten-room')],
            [DictKeyCodes.RpcAndPlugins.Plugins, V.strArr(['test-room'])],
            [DictKeyCodes.GameSettings.GameFlags, V.i32(43)]
        ]));
        assert(joinResp.return_code === 0, '通过房间插件加入房间: ' + joinResp.debug_message);
        const actorAlice = joinResp.parameters.get(DictKeyCodes.GameAndActor.ActorNo).v;
        await sleep(100);
        assert(state.room.attach.includes('rewritten-room'), '房间插件 OnAttach');
        assert(state.room.create.some(x => x.startsWith('rewritten-room:auth-alice:true:false')), '房间插件 OnCreateGame 上下文');
        assert(state.auto.create.includes('rewritten-room'), '自动插件 OnCreateGame');
        assert(state.room.join.includes('rewritten-room:auth-alice:' + actorAlice), '房间插件 OnJoinGame');

        const blockTokenResp = await authNameUser(cfg, 'blockjoin', 'ok');
        assert(blockTokenResp.return_code === 0, '第二个用户认证');
        const tokenBlock = blockTokenResp.parameters.get(DictKeyCodes.LoadBalancing.Token).v;
        const master2 = new UdpPhotonClient('master-block');
        clients.push(master2);
        await master2.connect(cfg.host, cfg.masterPort);
        assert((await master2.httpInitToken(cfg.host, cfg.masterPort, cfg.appId, tokenBlock)).return_code === 0, '第二个主控认证');
        assert((await master2.req(OpCodes.Lobby.JoinLobby, new Map())).return_code === 0, '第二个加入大厅');
        const joinGameMaster = await master2.req(OpCodes.Matchmaking.JoinGame, map([
            [DictKeyCodes.GameAndActor.GameId, V.str('rewritten-room')],
            [DictKeyCodes.AuthAndLobby.CreateIfNotExists, V.u8(0)]
        ]));
        assert(joinGameMaster.return_code === 0, '主控加入已有房间');
        const tokenBlockGame = joinGameMaster.parameters.get(DictKeyCodes.LoadBalancing.Token).v;
        master2.close();
        await sleep(180);
        const gameBlock = new UdpPhotonClient('game-block');
        clients.push(gameBlock);
        await gameBlock.connect(cfg.host, cfg.gamePort);
        assert((await gameBlock.httpInitToken(cfg.host, cfg.gamePort, cfg.appId, tokenBlockGame)).return_code === 0, '被拒绝玩家游戏服认证');
        const blockJoinResp = await gameBlock.req(OpCodes.Matchmaking.JoinGame, map([
            [DictKeyCodes.GameAndActor.GameId, V.str('rewritten-room')]
        ]));
        assert(blockJoinResp.return_code === ErrorCodes.Matchmaking.PluginReportedError, 'OnJoinGame 失败返回插件错误: code=' + blockJoinResp.return_code + ', msg=' + blockJoinResp.debug_message + ', joins=' + state.room.join.join('|'));
        await sleep(60);
        assert(state.room.beforeJoin.includes('rewritten-room:auth-blockjoin'), 'BeforeJoin 回调');
        assert(state.room.join.some(x => x.startsWith('rewritten-room:auth-blockjoin:')), 'OnJoinGame 失败记录');
        gameBlock.close();
        await sleep(150);

        game1.send({
            kind: 'opreq',
            operation_code: OpCodes.Lite.RaiseEvent,
            parameters: map([
                [DictKeyCodes.RoutingAndEvents.Code, V.u8(210)],
                [DictKeyCodes.RoutingAndEvents.Data, V.str('orig')],
                [DictKeyCodes.RoutingAndEvents.ReceiverGroup, V.u8(1)]
            ])
        });
        const ev211 = await game1.waitEvent(211);
        const ev211Data = ev211.parameters.get(DictKeyCodes.RoutingAndEvents.Data);
        assert(ev211Data && ev211Data.t === 'ht', 'OnRaiseEvent 修改后的数据');
        assert(toJS(ev211Data.v.get(V.str('original'))) === 'orig', 'OnRaiseEvent 保留原始数据');
        assert(toJS(ev211Data.v.get(V.str('modified'))) === true, 'OnRaiseEvent 修改事件码与数据');
        assert(state.room.actorProps === 'joined', '房间插件设置 Actor 属性');
        assert(state.room.userIdProp === undefined, 'OnJoinGame 控制 PublishUserId');
        assert(state.room.gameProp === 'yes', '房间插件设置房间属性');

        game1.send({
            kind: 'opreq',
            operation_code: OpCodes.Lite.RaiseEvent,
            parameters: map([
                [DictKeyCodes.RoutingAndEvents.Code, V.u8(215)],
                [DictKeyCodes.RoutingAndEvents.Data, V.str('trigger')],
                [DictKeyCodes.RoutingAndEvents.ReceiverGroup, V.u8(1)]
            ])
        });
        const ev216 = await game1.waitEvent(216);
        const ev216Data = ev216.parameters.get(DictKeyCodes.RoutingAndEvents.Data);
        assert(ev216Data && ev216Data.t === 'ht' && toJS(ev216Data.v.get(V.str('fromGame'))) === true, '插件主动向指定玩家发送事件');
        assert(!game1.events.some(e => e.event_code === 215), '插件触发事件后原事件被取消');

        game1.send({
            kind: 'opreq',
            operation_code: OpCodes.Lite.RaiseEvent,
            parameters: map([
                [DictKeyCodes.RoutingAndEvents.Code, V.u8(212)],
                [DictKeyCodes.RoutingAndEvents.Data, V.str('cancel-me')],
                [DictKeyCodes.RoutingAndEvents.ReceiverGroup, V.u8(1)]
            ])
        });
        await sleep(120);
        assert(!game1.events.some(e => e.event_code === 212), 'OnRaiseEvent Cancel 不广播');
        const failEventResp = await game1.req(OpCodes.Lite.RaiseEvent, map([
            [DictKeyCodes.RoutingAndEvents.Code, V.u8(213)],
            [DictKeyCodes.RoutingAndEvents.Data, V.str('fail-me')],
            [DictKeyCodes.RoutingAndEvents.ReceiverGroup, V.u8(1)]
        ]));
        assert(failEventResp.return_code === ErrorCodes.Matchmaking.PluginReportedError, 'OnRaiseEvent Fail 返回插件错误');

        const blockedProps = new Hashtable();
        blockedProps.set(V.str('blocked'), V.bool(true));
        const blockedResp = await game1.req(OpCodes.Lite.SetProperties, map([
            [DictKeyCodes.Properties.Properties, V.ht(blockedProps)],
            [DictKeyCodes.RoutingAndEvents.Broadcast, V.bool(true)],
            [DictKeyCodes.GameAndActor.ActorNo, V.i32(actorAlice)]
        ]));
        assert(blockedResp.return_code === ErrorCodes.Matchmaking.PluginReportedError, 'BeforeSetProperties Fail 拦截');

        const rewriteProps = new Hashtable();
        rewriteProps.set(V.str('rewrite'), V.str('yes'));
        const rewriteResp = await game1.req(OpCodes.Lite.SetProperties, map([
            [DictKeyCodes.Properties.Properties, V.ht(rewriteProps)],
            [DictKeyCodes.RoutingAndEvents.Broadcast, V.bool(true)],
            [DictKeyCodes.GameAndActor.ActorNo, V.i32(actorAlice)]
        ]));
        assert(rewriteResp.return_code === 0, '属性改写设置成功');
        const evProp = await game1.waitEvent(EventCodes.PropertiesUpdate);
        const propHt = evProp.parameters.get(DictKeyCodes.Properties.Properties).v;
        assert(toJS(propHt.get(V.str('rewritten'))) === 'yes', 'BeforeSetProperties 改写属性名');
        assert(!propHt.has(V.str('rewrite')), 'BeforeSetProperties 移除旧属性名');
        await sleep(80);
        assert(state.room.beforeProps >= 2, 'BeforeSetProperties 计数');
        assert(state.room.afterProps >= 1, 'OnSetProperties 计数');

        const leaveResp = await game1.req(OpCodes.Lite.Leave, new Map());
        assert(leaveResp.return_code === 0, '主动离开房间');
        game1.close();
        await sleep(350);
        assert(state.room.leave.includes('rewritten-room:' + actorAlice), 'OnLeave 回调');
        assert(state.room.beforeClose.includes('rewritten-room'), 'BeforeCloseGame 回调');
        assert(state.room.close.includes('rewritten-room'), 'OnCloseGame 回调');
        assert(state.gamesRemoved.includes('rewritten-room'), 'gameRemoved 事件');

        const masterAgain = new UdpPhotonClient('master-again');
        clients.push(masterAgain);
        await masterAgain.connect(cfg.host, cfg.masterPort);
        assert((await masterAgain.httpInitToken(cfg.host, cfg.masterPort, cfg.appId, gameTokenAlice)).return_code === 0, '再次主控认证');
        assert((await masterAgain.req(OpCodes.Lobby.JoinLobby, new Map())).return_code === 0, '再次加入大厅');
        const plainJoinMaster = await masterAgain.req(OpCodes.Matchmaking.JoinGame, map([
            [DictKeyCodes.GameAndActor.GameId, V.str('plain-room')],
            [DictKeyCodes.AuthAndLobby.CreateIfNotExists, V.u8(1)]
        ]));
        assert(plainJoinMaster.return_code === 0, '主控 JoinGame 钩子创建房间');
        assert(state.masterJoinHook >= 1, 'masterJoinGame 钩子计数');
        const tokenPlain = plainJoinMaster.parameters.get(DictKeyCodes.LoadBalancing.Token).v;
        masterAgain.close();
        await sleep(180);
        const plain = new UdpPhotonClient('game-plain');
        clients.push(plain);
        await plain.connect(cfg.host, cfg.gamePort);
        assert((await plain.httpInitToken(cfg.host, cfg.gamePort, cfg.appId, tokenPlain)).return_code === 0, '普通房间游戏服认证');
        const plainJoin = await plain.req(OpCodes.Matchmaking.JoinGame, map([
            [DictKeyCodes.GameAndActor.GameId, V.str('plain-room')]
        ]));
        assert(plainJoin.return_code === 0, '普通房间加入');
        await sleep(100);
        assert(state.auto.attach.includes('plain-room'), '自动插件 OnAttach');
        assert(state.auto.create.includes('plain-room'), '自动插件 OnCreateGame');
        assert(!state.room.attach.includes('plain-room'), '未请求时不加载指定房间插件');
        plain.send({
            kind: 'opreq',
            operation_code: OpCodes.Lite.RaiseEvent,
            parameters: map([
                [DictKeyCodes.RoutingAndEvents.Code, V.u8(214)],
                [DictKeyCodes.RoutingAndEvents.Data, V.str('plain')],
                [DictKeyCodes.RoutingAndEvents.ReceiverGroup, V.u8(1)]
            ])
        });
        const ev214 = await plain.waitEvent(214);
        assert(ev214.parameters.get(DictKeyCodes.RoutingAndEvents.Data).v === 'auto-modified', '自动插件修改事件数据');
        assert(state.auto.raise.includes(214), '自动插件 OnRaiseEvent');
        plain.close();
        await sleep(450);
        assert(state.auto.leave.includes('plain-room'), '自动插件断线 OnLeave');
        assert(state.auto.beforeClose.includes('plain-room'), '自动插件 BeforeCloseGame');
        assert(state.auto.close.includes('plain-room'), '自动插件 OnCloseGame');
        assert(state.gamesRemoved.includes('plain-room'), '普通房间 gameRemoved');
        assert(state.playersJoined.some(x => x.startsWith('plain-room:')), 'playerJoined 事件');
        assert(state.playersLeft >= 1, 'playerLeft 事件');
        assert(state.messages.includes('opreq') && state.messages.includes('init'), 'message 钩子');
        assert(state.peerConnected >= 3, 'peerConnected 事件');
        assert(state.peerDisconnected >= 1, 'peerDisconnected 事件');
        const loadedCount = manager.plugin_manager.loaded.length;
        const failedCount = manager.plugin_manager.failed.length;
        manager.stop();
        await sleep(180);
        assert(state.unloaded === true, '异步 onUnload 回调');
        assert(state.events.includes('serverStopped'), 'serverStopped 事件');
        console.log('[插件测试] 全部通过，成功插件=' + loadedCount + '，失败插件=' + failedCount);
    } catch (e) {
        console.error('[插件测试] 失败:', e && e.stack ? e.stack : e);
        process.exitCode = 1;
    } finally {
        for (const c of clients) {
            try { c.close(); } catch (e) {}
        }
        if (manager) {
            try { manager.stop(); } catch (e) {}
        }
        await sleep(150);
        try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch (e) {}
    }
}

main().then(() => {
    setTimeout(() => process.exit(process.exitCode || 0), 100);
});
