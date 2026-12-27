const path = require('path');
const fs = require('fs');
const { ServerManager } = require('./src/server/server_manager');

let configArg = null;
for (const arg of process.argv.slice(2)) {
    if (arg === '--no-plugins') process.env.LUXON_DISABLE_PLUGINS = '1';
    else if (!arg.startsWith('--') && !configArg) configArg = arg;
}
const configPath = configArg ? path.resolve(configArg) : path.join(__dirname, 'config.yml');

if (!fs.existsSync(configPath)) {
    console.error(`[错误] 找不到配置文件: ${configPath}`);
    process.exit(1);
}

let manager;
try {
    manager = new ServerManager(configPath);
} catch (e) {
    console.error('[错误] 启动失败: ' + (e && e.stack ? e.stack : e));
    process.exit(1);
}

const shutdown = () => {
    try { manager.stop(); } catch (e) {}
    setTimeout(() => process.exit(0), 50);
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

manager.run().then(() => {
    process.exit(0);
}).catch(e => {
    console.error('[错误] 运行异常: ' + (e && e.stack ? e.stack : e));
    process.exit(1);
});
