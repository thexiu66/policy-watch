# Policy Watch

一个本地优先、只读的邮箱关键词监控面板。它可以同时监控 Gmail、多个 QQ 邮箱和多个网易邮箱（163、126、yeah.net），只在第一次发现匹配邮件时提醒，并保留可恢复的本地记录。

> 项目包含自动测试和安全边界，但任何软件都不能承诺绝对没有 Bug。请先用测试邮箱验证，再用于重要监控。

## 功能

- Gmail：Google OAuth 2.0，权限仅为 `gmail.readonly`
- QQ 邮箱：最多 5 个账号，IMAP TLS 993，只读打开 INBOX
- 网易邮箱：最多 5 个 163/126/yeah.net 账号，IMAP TLS 993
- 主题与正文精确短语搜索，跨重启去重
- 每个账号可独立暂停、恢复和断开；一个账号失败不会拖停其他账号
- Windows 系统通知、浏览器通知、页内强提醒和声音测试
- 可选 Telegram 私聊提醒，适合安卓手机免费接收（需自行创建 Bot）
- 自动诊断授权、网络、DNS、TLS、频率限制等连接问题
- OAuth 令牌和邮箱授权码使用 AES-256-GCM 加密后保存在本机
- 状态文件保留上一代安全副本，主文件损坏时自动恢复

## 5 分钟开始

### 1. 准备环境

安装 [Node.js 20 或更高版本](https://nodejs.org/)，然后运行：

```bash
git clone <repository-url>
cd policy-watch
npm ci
```

Windows PowerShell：

```powershell
Copy-Item .env.example .env
npm start
```

Linux/macOS：

```bash
cp .env.example .env
npm start
```

浏览器打开 <http://localhost:4173>。QQ 和网易邮箱不需要 Google 配置，可以直接连接。

### 2. 连接邮箱

- Gmail：先完成 [Gmail OAuth 新手教程](docs/GMAIL_SETUP.md)，重启后点击“连接 Gmail”。
- QQ：开启 IMAP，生成客户端授权码，参照 [QQ 邮箱教程](docs/QQ_SETUP.md)。
- 网易：开启 IMAP，生成客户端授权码，参照 [网易邮箱教程](docs/NETEASE_SETUP.md)。

授权码不是邮箱登录密码。请只在本机网页中填写，不要发到聊天、Issue 或截图里。

### 3. 设置关键词

默认关键词是 `Usage Policy Violation`，回看 7 天，每 5 分钟检查一次。你可以在面板里修改关键词、回看天数和检查间隔。

## Gmail OAuth 最短配置

1. 在 Google Cloud 创建项目并启用 Gmail API。
2. 配置 OAuth 同意屏幕。应用处于“测试”状态时，把自己的 Gmail 加入测试用户。
3. 创建“桌面应用”OAuth 客户端并下载 JSON。
4. 把 JSON 放在项目目录之外，在 `.env` 填写绝对路径：

```dotenv
GOOGLE_OAUTH_CLIENT_FILE=C:\path\to\google-oauth-client.json
GOOGLE_REDIRECT_URI=http://localhost:4173
```

不要提交 OAuth JSON。`.gitignore` 已屏蔽常见客户端密钥文件名。完整图文步骤见 [Gmail OAuth 新手教程](docs/GMAIL_SETUP.md)。

## 常见连接失败

网页会自动显示原因、排查步骤和官方帮助链接。常见情况包括：

| 提示 | 常见原因 | 处理 |
| --- | --- | --- |
| Google 拒绝授权 | 测试用户未添加、同意屏幕未配置 | 把当前 Gmail 加入测试用户后重新授权 |
| 授权码无效或 IMAP 未开启 | 填了登录密码，或邮箱端未开启 IMAP | 重新开启 IMAP 并生成客户端授权码 |
| 网络无法连接 IMAP | VPN、防火墙或运营商拦截 993 端口 | 切换网络，或配置 `IMAP_PROXY_URL` |
| DNS 失败 | VPN 切换后 DNS 不可用 | 恢复系统 DNS、关闭异常代理后重试 |
| TLS 证书失败 | 系统时间错误、代理替换证书 | 校准时间，关闭证书拦截；不要关闭证书校验 |
| 登录频率受限 | 短时间反复连接 | 等待 10–30 分钟后重试 |

更多内容见 [故障排查](docs/TROUBLESHOOTING.md)。

## 安卓免费提醒（可选）

项目内置可选 Telegram Bot。把 BotFather 创建的 Token 保存到 `data/telegram-bot-token.txt`，重启后在 Telegram 私聊机器人，按一次性配对提示绑定本人账号。完整步骤和安全说明见 [Telegram 教程](docs/TELEGRAM_SETUP.md)。不需要手机提醒时保持未配置即可。

## 代理与 VPN

Gmail API 使用 Node.js 标准代理环境变量：

```dotenv
HTTPS_PROXY=http://127.0.0.1:7890
HTTP_PROXY=http://127.0.0.1:7890
NO_PROXY=localhost,127.0.0.1,[::1]
```

QQ/网易 IMAP 可设置：

```dotenv
IMAP_PROXY_URL=http://127.0.0.1:7890
```

代理必须支持到 IMAP 993 端口的 CONNECT。更换 VPN 后如果无法连接，先关闭代理测试直连。

## 数据、备份与隐私

- 所有运行数据默认位于 `data/`，该目录不会被 Git 提交。
- `state.json` 保存设置、去重键、必要邮件元数据和事件记录；不保存正文。
- `state.json.previous` 是自动恢复副本。
- `vault.key`、`*.enc` 是本机加密材料，应一起备份并妥善保管。
- 不要把 `data/`、`.env`、OAuth JSON、授权码或日志上传到 GitHub。

备份时先停止程序，再复制整个 `data/` 目录。只复制 `.enc` 而不复制 `vault.key` 将无法解密。

## 撤销与卸载

- 面板中的“断开”只删除本机保存的令牌或授权码，不删除邮件。
- Gmail 可在 Google 账号的第三方访问页面撤销授权。
- QQ/网易可在邮箱安全设置中关闭 IMAP 或重新生成授权码。
- 卸载前停止程序，然后删除项目目录；需要保留记录时先备份 `data/`。

## 安全边界

服务默认只监听 `127.0.0.1`，并拒绝非 localhost 请求。请不要直接把 4173 端口暴露到公网。若要部署到云服务器，必须在前面增加 HTTPS、身份认证和访问控制，并理解授权码将保存在服务器上；个人使用更推荐在自己的电脑或家庭服务器运行。

项目不会发送、删除、归档、移动、标记已读、加星或修改任何邮件设置。点击“打开邮箱”只会打开官方邮箱页面。

## 开发与测试

```bash
npm ci
npm test
npm audit --omit=dev --audit-level=high
```

CI 在 Node.js 20 和 22 上执行测试，并做高危依赖审计。贡献前请阅读 [CONTRIBUTING.md](CONTRIBUTING.md)，安全问题请阅读 [SECURITY.md](SECURITY.md)。

## 许可证

[MIT](LICENSE)
