# Gmail OAuth 新手教程

## 一、创建 Google Cloud 项目

1. 打开 [Google Cloud Console](https://console.cloud.google.com/)。
2. 新建项目，进入“API 和服务”。
3. 在 API 库中搜索并启用 Gmail API。

## 二、配置 OAuth 同意屏幕

1. 打开 Google Auth Platform，填写应用名称和联系邮箱。
2. 选择适合自己的用户类型。
3. 应用处于测试状态时，在“Audience / 测试用户”中添加要连接的 Gmail。
4. 本项目请求的权限是 `https://www.googleapis.com/auth/gmail.readonly`。

出现 `403 access_denied` 时，最常见原因就是当前 Gmail 没有加入测试用户。

## 三、创建桌面客户端

1. 打开“凭据”，创建 OAuth 客户端 ID。
2. 应用类型选择“桌面应用”。
3. 下载 JSON，并保存在项目目录之外。

## 四、配置项目

复制 `.env.example` 为 `.env`，填写：

```dotenv
GOOGLE_OAUTH_CLIENT_FILE=C:\absolute\path\to\google-oauth-client.json
GOOGLE_REDIRECT_URI=http://localhost:4173
```

路径包含空格时直接填写完整路径，不要加多余引号。重启 `npm start`，打开 <http://localhost:4173>，点击“连接 Gmail”。

## 五、授权不成功

- `access_denied`：检查测试用户和同意屏幕。
- `invalid_grant`：检查系统时间，断开后重新授权。
- `redirect_uri_mismatch`：确认端口与 `.env` 完全一致，并使用桌面应用客户端。
- 浏览器成功但后台超时：参照 README 配置 `HTTPS_PROXY`，并保留 `NO_PROXY=localhost,127.0.0.1,[::1]`。

官方资料：[Gmail Node.js quickstart](https://developers.google.com/workspace/gmail/api/quickstart/nodejs)、[Gmail scopes](https://developers.google.com/workspace/gmail/api/auth/scopes)。
