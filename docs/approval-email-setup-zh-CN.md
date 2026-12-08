# 审批邮件通知配置（阿里企业邮）

适用于 0.2.2 及以后版本。先按[部署交接](external-deployment-handoff-zh-CN.md)完成程序和依赖更新，再配置邮件。0.2.1 及以前版本没有发信模块，添加以下参数不会发送通知。

## 1. 发信与收件规则

统一使用一个发信邮箱。人员收件地址读取“个人资料”的邮箱，无需分别提供账号密码。

| 动作 | 收件人 |
| --- | --- |
| 提交调研评审、报价或合同审批 | 当前负责的审批人 |
| 本级通过并进入下一级 | 下一环节当前有审批权限的人员 |
| 最终通过、退回、调研评审完成 | 当次实际点击发送审批/送评的人 |

邮件包含客户、项目、单据及版本、状态、结果说明和系统地址。文件与审批操作在系统内完成，点击地址后仍须登录。客户交接或账号停用后，发送前复核当前权限；已完成的待办不再发送过期提醒。历史未发送邮件的旧审批不会在首次开启功能时自动补发。

审批与通知任务同批保存，邮件在后台发送。投递失败最多自动尝试 5 次，间隔约 1、2、4、8 分钟；审批状态正常保存。邮件服务器接受邮件不等于收件人已收到或已读。SMTP 响应丢失或服务异常退出后的重试可能造成重复投递，同一任务使用固定邮件标识便于排查。

## 2. 填写服务器配置

阿里企业邮通用 SMTP 地址为 `smtp.qiye.aliyun.com`，SSL/TLS 端口为 `465`。确认该邮箱获准使用第三方客户端/SMTP；开启客户端安全密码后使用该安全密码。参数依据：[阿里邮箱官方配置文档](https://help.aliyun.com/zh/document_detail/36576.html)。应用服务器需要能够出站连接该地址的 465 端口。

按实际启动方式编辑已使用的配置文件：

- 按本仓库 systemd 示例部署：`/etc/haihong-presales-hub/haihong.env`。
- 直接在项目目录执行 `npm start`：项目根目录的 `.env`。
- Docker Compose：按下方“Docker Compose 配置”将同一组参数传入应用容器，重新创建应用容器后生效。
- 其他进程管理器：在该服务的环境变量中设置同一组参数，并按原有流程重新加载配置。已有进程环境变量优先于项目 `.env`。

添加或修改以下配置，将示例邮箱换成实际发信地址、占位密码换成客户端安全密码：

```dotenv
HH_MAIL_ENABLED=true
HH_MAIL_HOST=smtp.qiye.aliyun.com
HH_MAIL_PORT=465
HH_MAIL_SECURE=true
HH_MAIL_USER=notify@example.com
HH_MAIL_PASSWORD="在服务器填写客户端安全密码"
HH_MAIL_FROM=notify@example.com
HH_PUBLIC_BASE_URL=https://presales.example.com
```

`HH_MAIL_USER` 与 `HH_MAIL_FROM` 通常填写同一个完整发信邮箱。`HH_PUBLIC_BASE_URL` 填人员实际访问系统的地址，包含所需端口；填写根地址，不带账号密码、子路径或查询参数。该地址用于邮件中的链接，不能填写服务器内部的 `127.0.0.1`。

真实客户端安全密码仅保存在服务器的受限配置文件或进程环境中，保留现有的配置文件读取权限，不提交到 GitHub。systemd 示例的配置文件由 root 持有并限制为 `0600`，systemd 读取后将环境变量交给应用；直接运行时 `.env` 应仅允许运行账号读取。

### Docker Compose 配置

`.env.example` 是通用模板，真实账号和授权码填写在服务器私有文件中。例如，在应用代码目录之外创建 `/opt/haihong-presales-hub/mail.env`，只放上面的 8 项邮件参数。将示例邮箱、客户端安全密码及系统地址替换为实际值，参数逐行填写，行末不加反斜杠。`HH_PUBLIC_BASE_URL` 使用员工实际访问系统的协议、IP／域名和端口，填写根地址。

在现有 Compose 文件的应用服务下追加 `env_file`，保留原有镜像、端口、环境项和数据挂载。下例的 `app` 为示意服务名，应使用实际名称；已有 `env_file` 时把私有文件追加到原列表末尾。

```yaml
services:
  app:
    env_file:
      - /opt/haihong-presales-hub/mail.env
```

`environment` 中的同名变量会覆盖 `env_file`，应核对已有的 `HH_MAIL_*` 和 `HH_PUBLIC_BASE_URL`，尤其是 `HH_MAIL_ENABLED` 的旧值。Compose 目录里的 `.env` 默认用于变量替换，仅放置该文件并不会自动将所有参数传入容器；使用 `env_file` 或逐项 `environment` 引用。[Docker 环境变量说明](https://docs.docker.com/compose/how-tos/environment-variables/set-environment-variables/)、[优先级说明](https://docs.docker.com/compose/how-tos/environment-variables/envvars-precedence/)。

配置文件限制为仅部署账号或管理员可读，不纳入 Git、构建上下文或镜像。Docker 会将 `env_file` 内容作为容器环境变量传入，因此此文件无需挂载到容器中。

## 3. 检查配置并发送一封测试邮件

下面两组命令按实际启动方式选一组。默认检查只连接 SMTP、协商 TLS 并认证；只有显式提供 `--to` 才发送测试邮件。

**项目根目录 `.env` 方式**：

```bash
npm run mail:check
npm run mail:check -- --to 接收测试邮件的完整邮箱
```

Windows PowerShell 若拦截 `npm.ps1`，使用 `npm.cmd`。

**systemd 配置文件方式**：

```bash
cd /opt/haihong-presales-hub/current
sudo /usr/bin/node --env-file=/etc/haihong-presales-hub/haihong.env scripts/check-mail.js
sudo /usr/bin/node --env-file=/etc/haihong-presales-hub/haihong.env scripts/check-mail.js --to 接收测试邮件的完整邮箱
```

**Docker Compose 方式**：先按原有运维流程备份，并确认数据库和附件已有持久化挂载。使用原来的 Compose 目录、文件及项目名重新创建应用服务，使新环境变量生效；仅执行 `docker compose restart` 不会应用新的环境变量。[Docker 生效说明](https://docs.docker.com/reference/cli/docker/compose/up/)。

下面假设 Compose 文件名为 `docker-compose.yaml`、服务名为 `app`、容器默认工作目录为应用目录。使用实际服务名和工作目录执行，不改动现有数据挂载。

```bash
docker compose -f docker-compose.yaml up -d --no-deps app
docker compose -f docker-compose.yaml exec -T app node scripts/check-mail.js
docker compose -f docker-compose.yaml exec -T app node scripts/check-mail.js --to 接收测试邮件的完整邮箱
```

先以自己可以检查的邮箱为收件人。命令提示邮件服务器已接受后，核对收件箱及垃圾邮件箱；这一步也核对发件地址是否被邮件服务器允许。配置检查不会输出密码或服务端原始认证响应。

## 4. 重启并验证业务通知

systemd 示例：

```bash
sudo systemctl restart haihong-presales-hub
sudo systemctl status haihong-presales-hub --no-pager
```

其他启动方式按原有运维方法重启。启用后，用经业务允许的测试单据验证提交、逐级通过、最终通过/退回及调研结论通知；查看单据时权限仍按当前账号执行。程序每约 5 秒检查一次待发任务。

## 5. 查询失败与重试

项目 `.env` 方式：

```bash
npm run mail:status
```

systemd 配置文件方式：

```bash
cd /opt/haihong-presales-hub/current
sudo /usr/bin/node --env-file=/etc/haihong-presales-hub/haihong.env scripts/mail-status.js
```

`WAITING` 为等待投递，`SENT` 为 SMTP 已接受，`FAILED` 为发送失败，`SKIPPED` 为单据状态、权限或账号变化后不再投递。状态输出不包含认证凭据。管理员也可查询受权限保护的 `GET /api/admin/mail-status`。

| 错误码 | 处理 |
| --- | --- |
| `EDNS` | 域名解析失败，尚未进入账号认证；检查 SMTP 主机名、服务器 DNS，以及代理／隧道对解析的影响。解析正常后继续检查 465 连接与 TLS，不仅凭此错误判断密码是否正确 |
| `EAUTH` | 核对完整邮箱、第三方客户端权限及客户端安全密码 |
| `ETIMEDOUT` / `ECONNECTION` / `ESOCKET` | 核对 SMTP 地址、465 出站连接、TLS 与服务器网络 |
| `RECIPIENT_EMAIL_MISSING` | 补齐对应人员个人资料中的有效邮箱 |
| `MAIL_RECIPIENT_REJECTED` | 核对收件邮箱和企业邮箱发信限制 |
| `PROCESS_RESTARTED` | 进程在发送中中断，任务会在次数允许时重试 |

修正问题后，需管理员或有服务器维护权限的人员显式重试失败任务：

```bash
# 项目 .env 方式
npm run mail:status -- --retry-failed

# systemd 配置文件方式
sudo /usr/bin/node --env-file=/etc/haihong-presales-hub/haihong.env scripts/mail-status.js --retry-failed
```

此操作重新排队失败任务，随后由运行中的应用投递，发送前仍复核权限。SMTP 凭据不通过业务接口维护或返回。

## 6. 暂停通知

将 `HH_MAIL_ENABLED=false` 并重启服务。此后审批继续执行且不新增邮件任务。之前的任务及发送记录保留；重新启用时，仍有效的未完成任务会继续处理。升级后新增的队列表随原数据库一同备份，回退须沿用部署交接中的同批备份与隔离恢复方法。
