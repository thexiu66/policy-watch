# 网易邮箱新手教程

支持 `@163.com`、`@126.com` 和 `@yeah.net`，每类安装最多连接 5 个网易账号。

1. 登录对应的网易网页邮箱。
2. 打开设置中的 POP3/SMTP/IMAP 页面。
3. 开启 IMAP 服务，完成验证并生成 16 位客户端授权码。
4. 在 Policy Watch 填写完整邮箱地址和授权码。

项目根据域名连接官方服务器：

- `@163.com` → `imap.163.com:993`
- `@126.com` → `imap.126.com:993`
- `@yeah.net` → `imap.yeah.net:993`

三者都强制 TLS 并以只读方式打开 INBOX。不要填写网页登录密码。查看 [网易官方授权码说明](https://help.mail.163.com/faqDetail.do?code=d7a5dc8471cd0c0e8b4b8f4f8e49998b374173cfe9171305fa1ce630d7f67ac2a5feb28b66796d3b)。
