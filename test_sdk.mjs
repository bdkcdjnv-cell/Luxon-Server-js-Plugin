import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { createRealtimeClient, isRealtimeError } from '@photonengine/realtime-core';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const require = createRequire(import.meta.url);
const { ServerManager } = require('./src/server/server_manager.js');

const args = process.argv.slice(2);
const noServer = args.includes('--no-server');
const configArg = args.find(a => !a.startsWith('--'));
const configPath = configArg ? path.resolve(configArg) : path.join(__dirname, 'config.yml');
const nameServerAddress = process.env.LUXON_SERVER_ADDRESS || '127.0.0.1:5058';
const appId = process.env.LUXON_APP_ID || 'test-app';
const appVersion = process.env.LUXON_APP_VERSION || '1.0';

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function waitForEvent(emitter, name, timeoutMs = 4000) {
    return new Promise((resolve, reject) => {
        let off = null;
        const timer = setTimeout(() => {
            if (off) off();
            reject(new Error(`等待事件 ${name} 超时`));
        }, timeoutMs);
        off = emitter.on(name, (payload) => {
            clearTimeout(timer);
            if (off) off();
            resolve(payload);
        });
    });
}

function log(...args) {
    console.log('[SDK测试]', ...args);
}

function logError(prefix, error) {
    if (isRealtimeError(error)) {
        console.error(`[SDK测试] ${prefix}: 错误码=${error.code}，消息=${error.message}`);
    } else {
        console.error(`[SDK测试] ${prefix}: ${error && error.stack ? error.stack : error}`);
    }
}

async function main() {
    let manager = null;
    const clients = [];
    try {
        if (!noServer) {
            manager = new ServerManager(configPath);
            manager.run();
            await sleep(300);
        }
        const client1 = await createRealtimeClient({ appId, appVersion, protocol: 'ws', autoPump: { intervalMs: 10 } });
        clients.push(client1);
        client1.on('disconnected', ({ cause }) => log('客户端1 已断开，原因:', cause));
        client1.on('error', (error) => logError('客户端1 收到错误', error));
        client1.on('warning', (warning) => log('客户端1 收到警告:', warning.code, warning.message));
        log('客户端1 正在连接', nameServerAddress);
        await client1.connect({ serverAddress: nameServerAddress, auth: { userId: 'sdk-user-1' }, username: '玩家一号' });
        log('客户端1 连接成功，用户:', client1.userId, '主控服务器:', client1.masterServerAddress, '状态:', client1.state);

        await client1.joinLobby();
        log('客户端1 已加入大厅');
        const room1 = await client1.createRoom('sdk-room', {
            maxPlayers: 4,
            customProperties: { map: '测试地图' },
            lobbyProperties: ['map']
        });
        log('客户端1 创建房间成功:', room1.name, '人数:', room1.playerCount, '是否房主:', room1.isMasterClient);

        const receivedOn1 = [];
        client1.onEvent(1, ({ senderNumber, data }) => {
            receivedOn1.push({ senderNumber, data });
            log('客户端1 收到事件1:', senderNumber, JSON.stringify(data));
        });
        const propsChangedPromise = waitForEvent(client1, 'roomPropertiesChanged', 4000);
        room1.setProperties({ round: 1 });
        const propsChanged = await propsChangedPromise;
        log('客户端1 房间属性已更新:', JSON.stringify(propsChanged.changed));

        const client2 = await createRealtimeClient({ appId, appVersion, protocol: 'ws', autoPump: { intervalMs: 10 } });
        clients.push(client2);
        client2.on('disconnected', ({ cause }) => log('客户端2 已断开，原因:', cause));
        client2.on('error', (error) => logError('客户端2 收到错误', error));
        await client2.connect({ serverAddress: nameServerAddress, auth: { userId: 'sdk-user-2' }, username: '玩家二号' });
        log('客户端2 连接成功，用户:', client2.userId);
        await client2.joinLobby();
        const joined1Promise = waitForEvent(client1, 'playerJoined', 4000);
        const room2 = await client2.joinRoom('sdk-room');
        const joined1 = await joined1Promise;
        log('客户端2 加入房间成功:', room2.name, '人数:', room2.playerCount, '客户端1看到玩家加入:', joined1.player.number);

        const receivedOn2 = [];
        client2.onEvent(1, ({ senderNumber, data }) => {
            receivedOn2.push({ senderNumber, data });
            log('客户端2 收到事件1:', senderNumber, JSON.stringify(data));
        });
        const eventOn2Promise = new Promise((resolve, reject) => {
            client2.onEvent(1, ({ senderNumber, data }) => resolve({ senderNumber, data }));
            setTimeout(() => reject(new Error('等待事件1超时')), 4000);
        });
        client1.sendEvent(1, { hello: '来自客户端1', value: 42 });
        const eventOn2 = await eventOn2Promise;
        log('事件转发成功:', eventOn2.senderNumber, JSON.stringify(eventOn2.data));

        const eventOn1Promise = new Promise((resolve, reject) => {
            client1.onEvent(1, ({ senderNumber, data }) => resolve({ senderNumber, data }));
            setTimeout(() => reject(new Error('等待客户端2事件超时')), 4000);
        });
        client2.sendEvent(1, { hello: '来自客户端2', value: 99 });
        const eventOn1 = await eventOn1Promise;
        log('反向事件转发成功:', eventOn1.senderNumber, JSON.stringify(eventOn1.data));

        const leftPromise = waitForEvent(client1, 'playerLeft', 4000);
        await client2.leaveRoom();
        const leftInfo = await leftPromise;
        log('客户端2 离开房间，客户端1收到离开事件，玩家编号:', leftInfo.playerNumber);
        client2.dispose();

        await client1.leaveRoom();
        log('客户端1 离开房间');
        client1.dispose();
        log('测试全部通过');
    } catch (e) {
        logError('测试失败', e);
        process.exitCode = 1;
    } finally {
        for (const c of clients) {
            try { c.dispose(); } catch (err) {}
        }
        if (manager) {
            manager.stop();
            await sleep(100);
        }
    }
}

main().then(() => {
    setTimeout(() => process.exit(process.exitCode || 0), 100);
}).catch((e) => {
    logError('脚本异常', e);
    process.exit(1);
});
