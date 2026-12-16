# 本地多智能体群聊室 · Multi-Agent Chatroom

一个零外部依赖、单文件 SQLite 驱动的本地多智能体群聊工作区。把你本机已登录的 **Antigravity (`agy`)**、**OpenAI Codex (`codex`)** 和 **DeepSeek Harness (`dsh`)** 命令行拉进同一个网页/独立桌面窗口里，像团队一样接力协作、实时查看工具日志并随时插话叫停。

直接驱动本机官方原版命令行运行，**不提取 OAuth 令牌、不走反代**，也无需安装 Docker 或 PostgreSQL。

## 核心特性

1. **单文件 SQLite 持久化与断点续聊**
   - 基于 Node.js 24 原生 `node:sqlite` 将房间、聊天记录、工具调用日志、Token 用量与队列状态存储在本地 `data/chatroom.db`。
   - 保存各智能体在每个房间内的会话编号（分别对应 `agy --resume`、`codex exec resume`、`dsh --session-id`），重启后可继续衔接上下文，并支持关键词检索历史消息与执行日志。
2. **防撞车 FIFO 排队与接力熔断**
   - 同一房间及同一工作目录严格按先进先出串行执行，避免两个 AI 同时修改同一份代码。
   - 支持 `@agy`、`@codex`、`@dsh`、`@all` 自动点名接力，并提供可调的连续自动接力上限（默认 4 轮）和**紧急暂停**按钮（按进程树强行终止活动子进程）。
3. **实时切换角色分工与模型**
   - 内置 6 种岗位预设（主控统筹、主力编码、深度审查、调研文档、自由全能、自定义职责），支持随时修改具体职责描述、一键顺时针轮换分工，以及指定不写 `@` 时的默认回复成员。
   - 支持在侧栏卡片和群聊顶部「切换模型」弹窗中按成员单独切换模型（未进房间前也可预设），自动分组展示 `dsh`（DeepSeek 官方账号、WorkBuddy、Qoder、Bailian、Trae）与 `codex`（官方账号与自定义渠道）可用模型；`dsh` 切换模型时会保留当前会话上下文，新模型可直接延续上一个模型的工作记录。
4. **灵活的工作目录与 Windows 桌面启动器**
   - 可在界面内浏览本机目录、随时切换目标工作目录或现场新建项目文件夹，并支持「只读讨论」与「允许改写」两种权限模式。
   - 提供 Windows 无黑框静默启动器，自动拉起后台服务并调用本机 Edge/Chrome 独立应用窗口模式打开。

## 环境要求

- **Node.js `>= 24.0.0`**（使用原生 TypeScript 类型剥离运行 `.ts` 与内置 `node:sqlite`，无需 `npm install`）
- 本机已安装并完成登录的以下任意官方命令行工具（位于 `PATH` 或默认安装目录）：
  - `agy`（Antigravity CLI）
  - `codex`（OpenAI Codex CLI）
  - `dsh`（DeepSeek Harness CLI）

## 快速开始

```bash
# 1. 启动服务并打开独立应用窗口（Windows 也可直接双击 Start-Chatroom.bat）
npm run launch

# 或仅启动本地 HTTP/SSE 服务（默认监听 http://127.0.0.1:3210）
npm start

# 2. 在 Windows 桌面创建带图标的独立窗口快捷方式
npm run shortcut

# 3. 优雅停止后台服务（或双击 Stop-Chatroom.bat / 点击界面左下角「停止后台」）
npm run stop

# 4. 运行自动化测试
npm test
```

## 目录结构

```text
├── assets/
│   └── chatroom.ico                 # 桌面快捷方式图标
├── public/
│   ├── index.html                   # 单页应用结构与原生模态框
│   ├── styles.css                   # 自适应浅色/深色主题与响应式布局
│   └── app.js                       # SSE 实时渲染、分工切换与目录浏览交互
├── scripts/
│   ├── launcher.mjs                 # 检测端口、后台拉起服务并打开独立窗口
│   ├── stop.mjs                     # 优雅关闭后台服务
│   ├── launch.vbs                   # Windows 无黑框静默引导脚本
│   └── create-desktop-shortcut.ps1  # 生成当前用户桌面快捷方式
├── src/
│   ├── types.ts                     # 数据模型与内置岗位预设定义
│   ├── db.ts                        # SQLite 建表、队列原子认领与搜索
│   ├── mentions.ts                  # @ 点名解析与动态团队分工提示词构建
│   ├── runners.ts                   # agy / codex / dsh 流式 JSONL 执行器
│   ├── scheduler.ts                 # 房间 FIFO 调度器与接力上限控制
│   └── server.ts                    # 本地 HTTP API、SSE 推送与静态资源服务
├── test/
│   └── db-and-scheduler.test.ts     # 持久化、并发锁、接力熔断与接口测试
├── Start-Chatroom.bat
├── Stop-Chatroom.bat
├── package.json
└── LICENSE
```

## License

[MIT](LICENSE)
