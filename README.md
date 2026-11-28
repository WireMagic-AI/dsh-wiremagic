# WireMagic Canvas — DeepSeek Harness plugin

**English summary.** This DeepSeek Harness plugin connects your Harness agent to the running
[WireMagic](https://wiremagic.ai) desktop app. The agent gets WireMagic's Agent Bridge tools plus
a one-call `wiremagic_diagram` tool for native flowcharts and architecture diagrams, and the
Harness sidebar gets a live canvas panel. Everything stays on your machine: the plugin only talks
to WireMagic on `127.0.0.1`.

---

通过 DeepSeek Harness 直接操作正在运行的 **WireMagic（逸笔）桌面应用**：把 WireMagic 的 Agent
Bridge（本地 Streamable HTTP MCP）接入 Harness，让智能体可以新建项目和页面、画原生的流程图与
架构图节点、写入真实的 `flows_to` / `depends_on` 连线、导出预览并保存项目；同时在 Harness 左侧栏
加一个「WireMagic 画布」页面（连接状态、项目信息、实时预览、打开和连接按钮）。

![agent 用本插件画的流程图](./docs/flow-demo.png)

## 需要什么

- [WireMagic](https://wiremagic.ai) 桌面应用。推荐 **1.1.0 或更新版本**：原生连线通过应用自己的
  Agent Bridge 连线工具写入。1.0.5 也能用，但连线会退回为视觉箭头。
- DeepSeek Harness（desktop profile）。

本插件**不会直接改写 `.wiremagic` 文件**，所有画布改动都经过 WireMagic 自己的 Agent Bridge，可以在
应用里撤销。

## 安装

1. 克隆本仓库：

   ```sh
   git clone https://github.com/WireMagic-AI/dsh-wiremagic.git
   ```

2. 在 Harness 会话里让智能体执行（`target` 换成你克隆到的目录）：

   ```
   plugin_manager({
     action: "install_bundle",
     target: "<你的目录>/dsh-wiremagic"
   })
   ```

安装后左侧栏出现 **WireMagic** 图标，智能体的工具列表里出现 `wiremagic_*`。

移除：`plugin_manager({ action: "remove_bundle", target: "dsh-wiremagic" })`。

## 第一次连接

在 WireMagic 1.1.0 里：开始面板点 **连接你的 AI agent**，连接是关着的话先点 **打开**，选
**DeepSeek**，点 **复制连接配置**；然后在 Harness 左侧栏的 WireMagic 页面点 **从剪贴板连接**。
（1.0.5 在 **设置 → Agent Bridge** 里开启并选择「允许编辑」，再点「复制连接配置」。）

插件也会按下面的顺序自动找连接，直到认证成功：

1. 插件行 `config.url` / `config.token`（可选，显式覆盖）；
2. 环境变量 `WIREMAGIC_DESIGN_MCP_TOKEN`（以及 `WIREMAGIC_DESIGN_MCP_PORT` / `_URL`）；
3. 本插件保存过的连接（`~/.dsh/storages/wiremagic-bridge/connection.json`，权限 0600）；
4. 本机 AI 客户端配置里的 `wiremagic` 条目：`~/.codex/config.toml`、`~/.claude.json`、
   `~/.cursor/mcp.json`（WireMagic 的「一键配置」会写这些文件）；
5. 剪贴板：只在你点「从剪贴板连接」或工具 `wiremagic_connect` 传 `source: "clipboard"` 时读取。

令牌不会写进插件配置或对话；连接成功后只以 0600 权限存到上面第 3 项的位置，面板只显示掩码。

## 面板

左侧栏 **WireMagic** 图标打开的页面里有：连接状态、原生连线是否可用、Bridge 地址与令牌来源、
当前项目（名称、页数、控件数、有无未保存修改）、画布实时预览，以及未连接时的三步指引和
「自动连接 / 从剪贴板连接 / 打开 WireMagic」按钮。

## 智能体工具

本插件注册的高层工具：

| 工具 | 作用 |
| --- | --- |
| `wiremagic_status` | 连接、项目、工具数和下一步建议；`refreshProject` 强制刷新项目摘要。 |
| `wiremagic_connect` | 重新连接；`source: "clipboard"` 读取剪贴板里的连接配置。 |
| `wiremagic_open_app` | 启动或切到 WireMagic，可选打开一个 `.wiremagic` 文件，并等 Bridge 可用。 |
| `wiremagic_diagram` | 一次调用画出流程图或架构图：原生节点、原生连线（或箭头回退）、PNG 预览。 |

连上之后，WireMagic 的全部 Agent Bridge 工具（1.1.0 为 39 个）会以原名转发进来，例如
`wiremagic_create_controls`、`wiremagic_connect_controls`、`wiremagic_export_preview`；预览图片会作为
图片内容进入对话。重连后工具自动同步。

## `wiremagic_diagram` 用法

```json
{
  "title": "用户登录流程",
  "diagramType": "flow",
  "direction": "TB",
  "connectors": "auto",
  "nodes": [
    { "id": "start", "label": "开始", "kind": "start_end" },
    { "id": "check", "label": "输入合法？", "kind": "decision" },
    { "id": "success", "label": "进入首页", "kind": "process" },
    { "id": "failure", "label": "提示错误", "kind": "process" }
  ],
  "edges": [
    { "from": "start", "to": "check" },
    { "from": "check", "to": "success", "label": "是" },
    { "from": "check", "to": "failure", "label": "否" }
  ]
}
```

节点 `kind`：

- `flow`：`start_end`、`process`、`decision`、`input_output`、`connector`、`subprocess`、
  `document`、`data_store`
- `architecture`：`client`、`service`、`database`、`cache`、`queue`、`external_system`、`person`、
  `object_storage`

`connectors`：

- `auto`（默认）：WireMagic 1.1.0+ 上通过 Agent Bridge 的 `wiremagic_connect_controls` 写入原生连线，
  每条是一个可撤销的步骤；旧版本没有连线工具时退回为视觉箭头。
- `native`：必须是原生连线，做不到就报错。
- `arrows`：只画视觉箭头。

![agent 用本插件画的架构图](./docs/architecture-demo.png)

## 配置（profile 里的插件行）

```yaml
- id: wiremagic-bridge
  name: 'dsh-wiremagic'
  config:
    autoConnect: true          # 激活时尝试连接一次（默认 true）
    url: 'http://127.0.0.1:14712/mcp'
    token: '...'               # 可选；一般不用，走自动发现
    previewScale: 2            # 预览 PNG 倍率 0.5–4
    requestTimeoutMs: 30000    # 单次 Bridge 请求超时
```

## 隐私

- 只连本机 `127.0.0.1` 上的 WireMagic，不访问其他网络地址。
- 读取的本机文件只有上面「第一次连接」列出的那些，且只取 `wiremagic` 条目。
- 面板的同源接口拒绝其他来源的请求。

## 源码结构

| 文件 | 作用 |
| --- | --- |
| `index.js` | Host 插件：连接状态机、令牌发现、工具注册、面板路由、系统提示词。 |
| `mcp.js` | 最小的 Streamable HTTP MCP 客户端、连接发现、图片和文本结果解析。 |
| `diagram.js` | 布局、原生节点创建、经 Agent Bridge 写入原生连线、箭头回退、自检。 |
| `project-file.js` | 早期版本在 1.0.5 上写原生连线时用的文件路径；公开版不启用。 |
| `client.js` | Web 面板：侧栏图标、主页面、同源轮询与操作。 |
| `cordis.patch.yml` | profile 插件行。 |
| `locale/en.json`、`locale/zh.json` | 插件管理器里显示的名称和说明。 |

## 相关

- WireMagic 官网：[wiremagic.ai](https://wiremagic.ai)
- WireMagic 与 agent 的公开仓库（技能、示例、问题反馈）：
  [WireMagic-AI/WireMagic](https://github.com/WireMagic-AI/WireMagic)

MIT License.
