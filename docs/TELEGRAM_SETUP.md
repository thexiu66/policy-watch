# Telegram 安卓提醒（可选）

Telegram Bot 可作为免费电话提醒的替代方案。它需要联网并会把提醒内容发送给 Telegram，因此只建议显示最少必要信息，并只绑定自己的私聊账号。

1. 在 Telegram 中找到官方 `@BotFather`，创建 Bot 并取得 Token。
2. 不要把 Token 发到 Issue、聊天截图或代码仓库。
3. Windows 可双击 `configure-telegram-token.cmd` 安全写入；其他系统在 `data/` 目录新建 `telegram-bot-token.txt`，只放一行 Token，并限制文件权限。
4. 重启 `npm start`。
5. 私聊自己的 Bot，按本地终端给出的一次性配对流程绑定本人账号。

也可在 `.env` 设置 `TELEGRAM_BOT_TOKEN`，但令牌文件通常更容易避免误提交。需要代理时：

```dotenv
TELEGRAM_PROXY_URL=http://127.0.0.1:7890
```

停止使用时，删除本地令牌文件并在 BotFather 撤销 Token。Telegram 是第三方服务，不配置时不会启动相关连接。
