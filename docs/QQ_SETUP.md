# QQ 邮箱新手教程

1. 登录 [QQ 邮箱](https://mail.qq.com/)。
2. 打开账号与安全设置，找到 SMTP/IMAP 服务。
3. 开启 IMAP 服务，按页面验证后生成 16 位客户端授权码。
4. 回到 Policy Watch，填写完整数字 QQ 邮箱和授权码。

请勿填写 QQ 登录密码。项目连接 `imap.qq.com:993`，启用 TLS 并以只读方式打开 INBOX。

如果提示授权失败：

1. 确认 IMAP 已开启。
2. 重新生成授权码，避免复制空格。
3. 等待一段时间，避免频繁登录触发限制。
4. 查看 [QQ 邮箱官方说明](https://service.mail.qq.com/detail/124/62?expand=11)。
