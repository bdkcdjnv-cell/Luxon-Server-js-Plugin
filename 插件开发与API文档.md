# LuxonServer JS 插件开发与 API 使用文档

本文档适用于 `LuxonServer-js-plugin`。每个插件是一个独立的文件夹，不需要编译，也不需要安装额外依赖。把插件文件夹放进 `plugins/` 目录并重启服务器即可加载。

## 1. 目录与加载规则

### 1.1 插件位置

默认插件目录为项目根目录下的 `plugins/`。`plugins/` 下的每一个子文件夹就是一个插件，插件目录根下散落的 `.js` 文件不再作为插件加载（会输出警告并忽略）。

官方标准模板只有两个文件：

```text
plugins/
└── my-plugin/
    ├── plugin.json    插件配置与信息
    └── index.js       插件入口
```

插件文件夹内可以继续放任意数量的 JS 文件和子目录，只有配置文件中指定的入口文件会被加载，不会被误当成独立插件；入口文件可以使用相对路径引用这些辅助文件。

官方模板位于 `examples/plugin-template/`，包含 `plugin.json` 和 `index.js`。

`plugin.json` 字段：

| 字段 | 说明 |
| --- | --- |
| `id` | 插件唯一标识，默认使用文件夹名；建议显式填写 |
| `name` | 插件显示名称 |
| `version` | 版本号 |
| `description` | 插件介绍 |
| `author` | 作者信息 |
| `main` | 入口文件相对路径，默认 `index.js`；也支持 `entry` 作为别名 |
| `requires` / `dependencies` | 依赖插件 `id` 数组 |

配置文件默认使用 `plugin.json`，也兼容 `plugin.yml`、`plugin.yaml`。入口文件必须位于插件文件夹内部，支持 `.js`、`.cjs`、`.mjs`；`.js` 导出 CommonJS 对象或函数，`.mjs` 使用默认导出。

加载器会：

1. 只扫描 `plugins/` 下的子文件夹，按文件夹名排序；根目录下散落的 `.js` 文件会被忽略并输出警告。
2. 读取插件文件夹内的 `plugin.json`（或 `plugin.yml`/`plugin.yaml`）；缺少配置文件视为加载失败。
3. 按 `main`/`entry` 或默认入口文件加载入口模块；入口不存在、路径越出插件目录或模块加载失败都会被隔离。
4. 校验 `id` 是否重复，解析 `requires`/`dependencies` 依赖并做拓扑排序。
5. 调用插件的 `setup(api, context)`。
6. 单个插件加载失败只记录中文错误日志并跳过，不影响服务器和其他插件；依赖它的插件也会被跳过。

添加、删除、修改插件后需要重启服务器，当前版本不提供热重载。

### 1.2 配置文件

`config.yml` 中可配置：

```yaml
Plugins:
  Enabled: true
  Directory: plugins
  Disable:
    - some-plugin-id
  Config:
    my-plugin:
      greeting: 你好
      limit: 10
```

- `Enabled`：设为 `false` 可关闭整个插件系统。
- `Directory`：插件目录。通过配置文件启动时，相对路径以配置文件所在目录为基准。
- `Disable`：禁用列表，匹配插件 `id`、名称、文件名或目录名，不区分大小写。
- `Config`：按插件 `id` 提供配置对象，在插件内通过 `api.config` 读取。

也可以使用命令行参数 `node start.js --no-plugins`，或设置环境变量 `LUXON_DISABLE_PLUGINS=1` 临时禁用插件系统。

### 1.3 插件配置文件与入口格式

`plugin.json` 示例：

```json
{
    "id": "my-plugin",
    "name": "我的插件",
    "version": "1.0.0",
    "description": "插件说明",
    "author": "作者",
    "main": "index.js",
    "requires": ["other-plugin-id"]
}
```

CommonJS 入口 `index.js` 示例：

```js
module.exports = {
    async setup(api, context) {
        api.logger.info('插件已加载');
        return () => {
            api.logger.info('插件清理');
        };
    },
    async onUnload(api, context) {
        api.logger.info('插件卸载');
    }
};
```

也可以直接导出一个函数，等同于只写 `setup`：

```js
module.exports = function setup(api) {
    api.logger.info('加载成功');
};
```

ESM 入口（例如 `main` 为 `index.mjs`）：

```js
export default {
    setup(api) {
        api.logger.info('ESM 插件加载成功');
    }
};
```

说明：

- 插件元信息优先从 `plugin.json` 读取；入口模块中的 `name`、`version`、`description`、`author`、`requires` 只在配置缺少对应字段时作为后备；`id` 默认使用文件夹名，也可以由配置中的 `id` 覆盖。
- `setup(api, context)`：必须提供（或使用 `onLoad`/`init` 别名，或直接导出入口函数）。可以是异步函数。
- `setup` 可以返回一个清理函数；服务器停止时按卸载顺序调用。
- `onUnload(api, context)`：可选，服务器停止时调用，支持异步函数，服务器会等待其完成。
- `context` 包含 `{ id, name, version, file, folder, manifestFile, manifest, server, manager, config, logger, api }`。
- `api.plugin` 包含 `{ id, name, version, description, author, file, folder, manifest }`。

## 2. 插件 API 对象

`setup(api, context)` 收到的 `api` 包含以下内容：

| 属性/方法 | 说明 |
| --- | --- |
| `api.apiVersion` | 当前插件 API 版本，值为 `1` |
| `api.plugin` | 插件元信息 `{ id, name, version, description, author, file, folder, manifest }` |
| `api.logger` / `api.log` | 带插件前缀的中文日志器，提供 `info`、`warn`、`error`、`debug` |
| `api.config` | 对应 `Plugins.Config.<插件id>` 的对象；未配置时为空对象 |
| `api.server` | `ServerManager` 原始对象，可直接访问 `apps`、`connections`、`get_connections()`、`get_regions()`、`add_scheduled_task()` 等 |
| `api.codes` | 协议常量模块，包含 `OpCodes`、`EventCodes`、`DictKeyCodes`、`ErrorCodes`、`GameProps`、`GameFlags`、`ActorProps`、`ReceiverGroup`、`CacheOperation`、`LobbyType`、`MatchmakingType`、`FindFriendsOptions`、`ICodes` 等 |
| `api.enet` | `{ DeliveryMode, ConnectionState, LogLevel }` |
| `api.values` | 值类型工具，见第 3 节 |
| `api.wrap` | 对象包装工具：`peer`、`game`、`gamePeer`、`event`、`request`、`props` |
| `api.on(name, handler)` | 注册钩子或事件；返回取消注册函数 |
| `api.registerHook(name, handler)` | 同 `api.on` |
| `api.registerOperation(opcode, handler, options)` | 注册自定义操作处理器 |
| `api.registerAuthProvider(type, handler)` | 注册自定义认证提供者 |
| `api.registerGamePlugin(name, definitionOrFactory, options)` | 注册房间插件 |
| `api.setDefaultAppSettings(settings)` | 为所有应用设置默认应用配置 |
| `api.setAppSettings(appId, settings)` | 为指定应用设置覆盖配置 |
| `api.schedule(delayMs, callback)` | 在主循环定时任务中执行回调 |

插件回调中的异常会被捕获并以中文错误日志记录；认证异常会转为认证失败响应，房间插件回调异常按 `continue` 处理，不会让服务器崩溃。

## 3. 值类型转换与 `api.values`

Photon 协议中的值在服务器内部表示为 `{ t, v }` 结构。插件通常直接使用普通 JavaScript 值即可，框架会完成转换。

```js
const { V, Hashtable, fromJS, toJS, strings, ints, bytes } = api.values;
```

`fromJS(value)` 的转换规则：

- `null` / `undefined` -> `null`
- 布尔值 -> `bool`
- 整数且在 32 位有符号范围内 -> `i32`；其他数字 -> `f64`
- `bigint` -> `i64`
- 字符串 -> `str`
- `Buffer` / `Uint8Array` -> `bytes`
- `Int16Array` / `Int32Array` / `BigInt64Array` / `Float32Array` / `Float64Array` -> 对应类型数组
- 普通数组 -> `object[]`（每个元素继续递归转换）；如果需要字符串数组、整数数组等，使用 `strings(arr)`、`ints(arr)`、`shorts(arr)`、`longs(arr)`、`floats(arr)`、`doubles(arr)`、`bools(arr)`、`bytes(buf)`
- `Map` -> `Hashtable`；键按字符串/数字转换，数字 0 到 255 作为 `u8`，其他整数作为 `i32`
- 普通对象 -> `Hashtable`，键为字符串
- 已有的 Photon 值 -> 复制后返回

`toJS(value)` 把 Photon 值转为普通 JavaScript 值：数组转为 JS 数组，`bytes` 转为 `Buffer`，`i64` 转为 `BigInt`，`Hashtable` 若所有键都是字符串则转为普通对象，否则转为 `Map`；`Dictionary` 转为 `Map`。

`Hashtable` 是底层哈希表类型，`api.values.Hashtable` 可直接使用；`toHashtable(value)` 把对象或 Map 转为 `Hashtable`。

## 4. 全局钩子与事件

通过 `api.on(name, handler)` 注册。处理器可以是同步函数，也可以是异步函数。对于需要等待结果的钩子，服务器会 `await` 处理器返回值；对于生命周期通知事件，服务器不等待异步处理完成，只按加载顺序触发并捕获异常。

### 4.1 消息与操作拦截

#### `message`

所有成功反序列化的消息（包括 `init`、普通操作请求、内部操作请求）在进入具体处理器前触发。

上下文：

```js
{
    server, handler, peer,        // peer 为 PeerFacade
    message,                     // 原始 Photon 消息对象，可直接修改
    cmdHeader,
    handled,                     // 设为 true 可停止后续处理
    cancel,
    replyRaw(payload),           // 发送原始载荷
    replyOperation(opCode, returnCode, params, debugMessage),
    replyEvent(eventCode, params, options)
}
```

处理器返回 `true`、`'stop'`、`'handled'`、`'cancel'`，或设置 `ctx.handled = true` 会停止后续服务器处理。适合做日志审计、协议修改或在协议层拦截特殊消息。

#### `operation`

普通 `OperationRequest` 在交给内置操作分发前触发。可用于实现自定义操作码，或拦截/改写已有请求。

上下文：

```js
{
    server, handler, peer,
    request,                     // RequestFacade，可读改 operationCode 与 parameters
    message, cmdHeader,
    handled, cancel,
    respond(returnCode, params, debugMessage)
}
```

`ctx.respond(...)` 会按当前请求的操作码发送响应并把 `handled` 设为 `true`；也可以直接 `ctx.peer.sendOperationResponse(...)` 后返回 `true`。

自定义操作码的快捷方式：

```js
api.registerOperation(200, ctx => {
    const data = ctx.request.get(api.codes.DictKeyCodes.RoutingAndEvents.Data);
    ctx.respond(0, {
        [api.codes.DictKeyCodes.RoutingAndEvents.Data]: {
            echo: data,
            plugin: api.plugin.id
        }
    });
}, { server: 'NameServer' });
```

`options.server` 可填 `'NameServer'`、`'MasterServer'`、`'GameServer'` 或 `'*'`（默认所有服务器）。

### 4.2 主控服务器钩子

#### `masterCreateGame`

在 `MasterServer` 创建房间前触发，位于查找大厅、生成房间 ID 之前。

上下文：

```js
{
    server, handler, peer,
    gameId,      // 可修改
    cancel       // 设为 true 可停止后续处理
}
```

返回 `true`/`'stop'` 或设置 `ctx.cancel = true` 会停止当前创建流程（插件应自行发送响应或执行自己的逻辑）。修改 `ctx.gameId` 可以改写最终创建的房间 ID。

#### `masterJoinGame`

在 `MasterServer` 加入房间前触发。

上下文：

```js
{
    server, handler, peer,
    gameId,            // 可修改
    createIfNotExists, // 可修改
    cancel
}
```

返回 `true` 或设置 `ctx.cancel = true` 停止处理。

### 4.3 生命周期通知事件

以下事件按触发顺序执行，允许异步处理器，但服务器不会等待其完成；异常会被记录日志。

| 事件名 | 上下文 |
| --- | --- |
| `serverStarted` | `{ server }` |
| `serverStopped` | `{ server }` |
| `peerConnected` | `{ server, peer }` |
| `peerDisconnected` | `{ server, peer, userId }` |
| `peerAuthenticated` | `{ server, peer, userId }` |
| `lobbyJoined` | `{ server, handler, peer, lobby }` |
| `lobbyLeft` | `{ server, handler, peer, lobby }` |
| `gameCreated` | `{ server, app, lobby, game }`（`game` 为 `GameFacade`） |
| `gameRemoved` | `{ server, app, lobby, game }` |
| `playerJoined` | `{ server, game, player, peer }`（`player` 为 `GamePeerFacade`） |
| `playerLeft` | `{ server, game, player, peer }` |

## 5. 认证提供者与应用设置

### 5.1 注册认证提供者

```js
api.registerAuthProvider(5, async ctx => {
    // ctx 包含：
    // type, requestedUserId, parameters, data, secret, authUrl,
    // peer, request, server, logger, api
    if (ctx.parameters === 'deny') {
        return { ok: false, code: api.codes.ErrorCodes.Auth.CustomAuthenticationFailed, message: '认证被拒绝' };
    }
    const userId = await verifyToken(ctx.requestedUserId, ctx.parameters);
    return { ok: true, userId };
});
```

返回值支持：

- 字符串：作为认证成功的用户 ID
- `{ ok: true, userId }`：认证成功
- `{ ok: false, code?, message? }`：认证失败，`code` 默认 `CustomAuthenticationFailed`
- 抛出异常：记录日志并返回认证失败

同一个认证类型只能注册一次，重复注册会失败并返回 `false`。认证处理器支持异步，服务器会等待结果。

### 5.2 应用配置覆盖

默认应用配置 `auth_mode` 为 `0`（Weak），所有认证类型都会按匿名用户处理，不会调用认证提供者。要在插件中使用自定义认证，需要通过设置覆盖 `auth_mode`：

```js
api.setDefaultAppSettings({
    auth_mode: 2,
    max_peers: 200
});

api.setAppSettings('my-app-id', {
    auth_mode: 1,
    allow_change_master: false
});
```

`auth_mode` 取值：

- `0`：Weak，全部按匿名认证处理
- `1`：Anonymous，认证类型 0 走匿名；非 0 类型调用对应认证提供者
- `2`：Strict，认证类型 0 被拒绝；非 0 类型必须提供用户 ID 并调用认证提供者

可覆盖字段：`auth_mode`、`custom_anonymous_uid_mode`、`anonymous_uid_prefix`、`max_peers`、`max_peers_per_game`、`max_game_count`、`allow_find_friends`、`allow_change_master`、`max_room_footprint_bytes`、`max_room_footprint_complexity`、`max_room_footprint_exceed_action`。

应用首次创建时读取这些设置，因此请尽量在插件 `setup` 阶段设置（插件在开始处理网络消息前加载）。

## 6. 房间插件

房间插件类似 Photon 的 GamePlugin，每个房间拥有独立的插件实例。注册时指定一个名称：

```js
api.registerGamePlugin('my-room-plugin', {
    autoAttach: false,
    onAttach(ctx) {},
    onCreateGame(ctx) {},
    beforeJoin(ctx) {},
    onJoinGame(ctx) {},
    onLeave(ctx) {},
    onRaiseEvent(ctx) {},
    beforeSetProperties(ctx) {},
    onSetProperties(ctx) {},
    beforeCloseGame(ctx) {},
    onCloseGame(ctx) {}
});
```

也可以用工厂函数返回回调对象：

```js
api.registerGamePlugin('my-room-plugin', async ({ game, api, logger, name }) => {
    return {
        onCreateGame(ctx) {
            logger.info('房间创建: ' + ctx.game.id);
        }
    };
});
```

`options.autoAttach` 或定义对象里的 `autoAttach`：

- `true`：每个房间创建时自动附加该插件，客户端不需要发送插件名，适合“装进服务器就生效”的服务端模组。
- `false`：只有客户端在 GameServer 的 `JoinOrCreateGame` 请求中通过 `Plugins` 参数（参数码 `DictKeyCodes.RpcAndPlugins.Plugins`，即 `204`，字符串数组）指定该名称时才附加。

自动插件会在房间创建时启动附加；指定插件在创建房间的第一个玩家请求中附加。插件名称重复时注册失败并返回 `false`。未知的房间插件名会记录警告并继续正常流程。

### 6.1 回调上下文与返回值

所有回调都可以是同步或异步函数。返回值：

- 不返回 / `undefined` / `null` / `true` / `'continue'`：继续
- `false` / `'fail'`：失败（具体效果见下表）
- `'cancel'`：取消（`onRaiseEvent` 中会静默丢弃事件；其他阶段按 `continue` 处理，与参考实现保持一致）

| 回调 | 触发时机 | 上下文 | 失败/行为说明 |
| --- | --- | --- | --- |
| `onAttach` | 插件实例附加到房间时 | `{ game, server, plugin, logger, api }` | 返回值忽略 |
| `onCreateGame` | 房间尚未创建（`is_created=false`），第一个玩家创建房间时 | `{ game, request, creator, isJoin, createIfNotExist }` | 返回 `fail` 会以 `PluginReportedError` 拒绝建房；`creator` 为 `PeerFacade` |
| `beforeJoin` | 房间已创建，新玩家加入前 | `{ game, request, joiner }` | 返回 `fail` 会以 `PluginReportedError` 拒绝加入；`joiner` 为 `PeerFacade` |
| `onJoinGame` | 玩家已加入房间、尚未返回加入响应前 | `{ game, request, joiner, publishUserId, broadcastActorProps }` | 返回 `fail` 会回滚加入并返回 `PluginReportedError`；设置 `ctx.publishUserId = false` 移除 Actor 的 UserId 属性；设置 `ctx.broadcastActorProps = false` 不在加入响应/事件中广播 Actor 属性 |
| `onLeave` | 主动离开或断线清理时（主动离开已处理过则断线时不重复触发） | `{ game, request, leaver }` | 主动 Leave 返回 `fail` 会拒绝离开并返回 `PluginReportedError`；断线时返回值忽略 |
| `onRaiseEvent` | 广播事件前，事件码合法性检查与缓存处理之前 | `{ game, request, raiser, event, cacheOp }` | 返回 `fail` 返回 `PluginReportedError`；返回 `cancel` 静默丢弃事件；可修改 `event` 的事件码、数据、接收者、频道、InterestGroup 等 |
| `beforeSetProperties` | 应用属性前 | `{ game, request, setter, broadcast, targetActorId, update, expected }` | 返回 `fail` 返回 `PluginReportedError`；可修改 `broadcast`、`targetActorId`、`update`、`expected`（均为 `PropsFacade`/`null`） |
| `onSetProperties` | 属性已应用、响应与属性更新事件已发送后 | 同上 | 返回 `fail` 只记录警告，不回滚属性 |
| `beforeCloseGame` | 最后一个玩家离开、房间即将进入关闭流程时 | `{ game, failedOnCreate }` | 服务器等待完成，返回值忽略 |
| `onCloseGame` | 房间从大厅移除时 | `{ game, failedOnCreate }` | 服务器等待完成，返回值忽略 |

`cacheOp` 为缓存操作码，可使用 `api.codes.CacheOperation` 判断。

## 7. 包装对象 API

插件回调中的对象都是包装后的友好对象，同时保留 `raw` 指向服务器内部对象。包装对象在每次上下文构建时创建，修改会直接作用于房间/连接状态。

### 7.1 `PeerFacade`

- 属性：`raw`、`server`、`userId`、`isAuthenticated`、`transportProtocol`、`remoteAddress`、`token`、`game`（若已加入房间则返回 `GameFacade`）
- `sendRaw(payload, { channel, mode })`
- `sendOperationResponse(operationCode, returnCode = 0, params = null, debugMessage = null)`；`params` 的键为数字参数码，值会自动转换
- `sendEvent(eventCode, params = null, { channel, mode, encrypted })`
- `disconnect()`

### 7.2 `RequestFacade`

- 属性：`raw`、`kind`、`operationCode`（可读写）、`encrypted`、`parameters`（原始 `Map`）
- `has(key)`、`get(key, fallback)`（返回值已转为 JS）、`getValue(key)`（返回原始 Photon 值）
- `set(key, value)`、`setValue(key, rawValue)`、`delete(key)`
- `keys()`、`entries()`、`toObject()`

### 7.3 `PropsFacade`

用于读写 `Hashtable` 属性，键支持字符串、数字（0 到 255 转为 `u8`，其他整数转为 `i32`）或原始 Photon 值。

- 属性：`raw`（底层 `Hashtable`）、`size`
- `has(key)`、`get(key, fallback)`、`getValue(key)`
- `set(key, value)`、`setValue(key, rawValue)`、`delete(key)`、`clear()`
- `keys()`、`values()`、`entries()`、`toObject()`

### 7.4 `EventFacade`

- 属性：`raw`、`code`、`senderActorId`、`deliveryMode`、`channel`、`interestGroup`、`data`（JS 值，可读写）、`receiverGroup`（`'others'`、`'all'`、`'masterClient'`）、`targetActors`（数组）
- `getData()` / `setData(value)`
- `getTopParam(code)`、`setTopParam(code, value)`、`setTopParamValue(code, rawValue)`、`deleteTopParam(code)`
- `toObject()`

修改 `data`、`code`、接收者等会自动清理事件的序列化缓存，确保后续广播使用新内容。

### 7.5 `GamePeerFacade`

- 属性：`raw`、`game`、`actorId`、`userId`、`isMaster`、`peer`（`PeerFacade` 或 `null`）、`properties`（该 Actor 属性的 `PropsFacade`）
- `getProperty(key, fallback)`、`setProperty(key, value, { broadcast = true })`、`removeProperty(key, { broadcast = true })`
- `hasInterestGroup(group)`、`setInterestGroup(group, enabled = true)`、`getInterestGroups()`、`setInterestGroups(groups)`
- `disconnect()`

`setProperty` 会按房间标志处理属性并可选广播属性更新事件；`removeProperty` 直接删除属性并广播空值更新。

### 7.6 `GameFacade`

- 属性：`raw`、`server`、`id`、`address`、`isCreated`、`isOpen`、`isVisible`、`isForceClosed`、`maxPlayers`、`masterActor`、`flags`、`playerCount`、`appId`、`appVersion`、`lobbyName`、`lobbyType`、`lobby`、`eventCache`、`pluginNames`、`players`（`GamePeerFacade` 数组）、`properties`（房间自定义属性 `PropsFacade`）、`customProperties`（普通对象快照）、`expectedUsers`
- 玩家查找：`getPlayer(actorId)`、`getPlayerByUserId(userId)`
- 房间属性：`getProperty(key, fallback)`、`setProperty(key, value, { broadcast = true })`、`removeProperty(key, { broadcast = true })`
- 内置房间设置：`setOpen(open, options)`、`setVisible(visible, options)`、`setMaxPlayers(n, options)`、`setMasterActor(actorId)`、`setPlayerTtl(ttl)`、`setEmptyRoomTtl(ttl)`、`setLobbyProperties(keys)`
- Actor 属性：`getActorProperty(actorId, key, fallback)`、`setActorProperty(actorId, key, value, { broadcast = true })`
- 广播事件：
  - `broadcastEvent(code, data = null, options = {})`
  - `sendEventTo(actorId, code, data = null, options = {})`
  - `sendEventToUser(userId, code, data = null, options = {})`
  - `options` 支持：`receivers`（`'all'`、`'others'`、`'masterClient'`、`'actors'`、数组或 `Set`）、`actors`、`senderActorId`、`deliveryMode`、`channel`、`interestGroup`、`topParams`（数字键对象或 Map）、`caching` 或 `cache`（`'doNotCache'`、`'addToRoomCache'`、`'addToRoomCacheGlobal'`）
- 管理操作：`kickActor(actorId)`、`kickUser(userId)`、`addExpectedUser(userId)`、`removeExpectedUser(userId)`、`close(kill = false)`
- `runPluginChain(method, rawCtx)`：供内部或高级插件手动触发房间插件链

## 8. 示例与验证

`examples/plugin-template/` 是官方插件标准模板（`plugin.json` + `index.js`）。`examples/plugins/` 提供可直接复制到 `plugins/` 的示例插件文件夹：

- `welcome-plugin/`：监听连接、认证、大厅、房间、玩家生命周期事件
- `room-plugin/`：注册 `example-room-plugin`，演示房间生命周期、事件修改、属性拒绝与改写
- `auth-plugin/`：演示自定义认证提供者，支持配置 `type`、`appId`
- `custom-op-plugin/`：注册操作码 `200` 并直接响应

验证方式：

```bash
node test_plugins.js
node test_udp_pun.js
node test_idle_udp.js
node test_cs_enet_idle.js
node test_sdk.mjs
```

`test_plugins.js` 会自动构造临时插件目录并启动服务器，覆盖插件文件夹加载、配置文件元信息读取、插件内辅助文件与子目录、自定义入口路径、ESM 插件、缺少配置隔离、根目录散落文件忽略、加载隔离、依赖、禁用列表、全局钩子、消息/操作拦截、主控建房/入房钩子、异步认证提供者、房间插件全生命周期、自动附加插件、属性/事件回调、断线离开与异步卸载。`test_udp_pun.js` 验证 PUN1-V16 与 PUN2-V18 的 UDP 流程。`test_idle_udp.js` 与 `test_cs_enet_idle.js` 分别使用项目自带 ENet 客户端和独立模拟 C#/PUN2 ENet 行为的客户端，在大厅与房间各保持长时间空闲连接，可通过环境变量 `LUXON_IDLE_SECONDS` 调整空闲秒数（默认 15 秒）。`test_sdk.mjs` 同时验证官方 Web SDK 的 WebSocket 路径。

## 9. 注意事项

- 插件与服务器运行在同一 Node 进程，属于可信代码，没有沙箱隔离。
- 需要等待结果的钩子（房间插件回调、认证提供者、`message`、`operation`、`masterCreateGame`、`masterJoinGame`）支持异步函数并由服务器等待；生命周期通知事件不等待异步处理。
- 房间插件回调中抛出异常会被记录并当作 `continue`，认证提供者抛出异常会返回认证失败。
- 尽量在插件 `setup` 阶段同步或异步完成初始化（服务器会在开始主循环前等待所有插件初始化完成）。
- 当前不支持热重载；修改插件后重启服务器即可。
- 直接访问 `ctx.game.raw`、`api.server` 等原始对象可以获得全部内部状态，但升级时需要关注内部实现变化。
- UDP 传输使用 ENet 保活：连接空闲时大约每秒发送一次可靠 Ping，默认约 10 秒无响应会判定超时；ENet 内部计时使用单调时钟，并且服务器在仍持续收到客户端数据时不会仅因单条可靠命令未确认而误断开。操作码 249 的应用层 Ping 操作也会返回成功响应。
- WebSocket 传输目前服务端不主动发送 WebSocket Ping，只响应客户端发来的 Ping；连接存活主要依赖底层 TCP 与双方业务流量。
