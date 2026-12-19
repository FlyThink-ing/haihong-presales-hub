# 海弘售前协同系统｜外网部署交接

更新日期为 2026-12-19，对应程序版本 1.1.0。本文主体适用于使用 Node.js、SQLite、systemd 和 Nginx 的 Linux 单实例部署。已有 Docker Compose 实例的邮件配置见[专用说明](approval-email-setup-zh-CN.md#docker-compose-配置)，不直接套用 systemd 的配置路径和重启命令。升级已有实例前阅读第 16 节，较早版本还需按原版本核对第 8 至 15 节及 [更新记录](../CHANGELOG.md)。

## 1. 交付范围与服务器信息

| 项目 | 首发配置 |
|---|---|
| 入口 | 公司域名的 HTTPS 地址，Nginx 转发至 `127.0.0.1:4173` |
| 功能 | `CORE`。客户管理（含项目机会、个人标星和跟进）、调研记录与技术评审、报价、合同、模板中心、提醒中心，以及管理员的账号、授权、字典和备份状态 |
| 正式数据 | `PRODUCTION`。独立的空数据库、附件目录与备份目录 |
| 登录 | 管理员发放独立账号。密码在终端隐式输入或由管理员设置，新建或重置后，用户下次登录必须改密 |
| 报价 | 从模板中心下载标准 Word 模板，在本地填写并转为 PDF。选择项目，填写含税金额及研发对接人、人天、成本，发送时明确需求依据，执行三级审批。系统核对客户和固定必填字段，金额由审核人对照原件核对 |
| 合同 | 按项目上传 PDF / DOCX；发送审批引用同项目生效报价，再走完整三级审批。内部通过不自动表示已签约 |

研发部经理、综合部经理和副总经理均可查看全公司的客户主档、联系人、报价及历史版本。售前只能查看自己当前负责的客户和报价。研发部经理只处理分给自己的一级审核，综合部经理处理二级审核，副总经理处理终审。经理已有的客户代录、日期补录和转让操作按原直属范围执行。审批备注在表格中保留一行，悬停或轻触可看全文。

正式上线前由运维确认部署主机、域名和证书、可访问人员、备份保留周期、异地副本位置和故障联络人。部署时使用交付的 Git 提交号，以便核对运行版本。生产数据在服务器中建立，测试数据库和客户附件由测试环境单独归档。

## 2. 首次安装

以下命令面向使用 systemd 的 Linux 主机。以具备 `sudo` 权限的运维账号操作。先安装 Git、Nginx、Node.js 22.13.0 或以上和 npm。若 SQLite 依赖安装时需要本机编译，按发行版安装 Python 3、make 和 C/C++ 工具链。

### 2.1 检出交付版本与安装依赖

替换仓库、分支与交付提交号。私有仓库通过已获授权的 GitHub 账号或运维凭据克隆。凭据由 Git 的凭据工具保管。

~~~bash
repo_url='https://github.com/OWNER/REPOSITORY.git'
delivery_branch='DELIVERY_BRANCH'
expected_commit='FULL_DELIVERY_COMMIT_SHA'
stage_dir="$(mktemp -d)"

git clone --branch "$delivery_branch" --single-branch "$repo_url" "$stage_dir/source"
git -C "$stage_dir/source" checkout --detach "$expected_commit"
git -C "$stage_dir/source" rev-parse HEAD
node --version
npm --version
command -v node

cd "$stage_dir/source"
npm ci --omit=dev
~~~

在验收环境先运行 `npm ci` 和 `npm test`。在目标主机安装依赖，使 SQLite 的本机模块与服务器的操作系统、CPU 和 Node.js 版本一致。systemd 模板默认使用 `/usr/bin/node`。如果实际路径不同，统一替换下文命令和服务文件中的 Node.js 路径。

### 2.2 创建运行账号和生产目录

~~~bash
id haihong-presales >/dev/null 2>&1 ||
  sudo useradd --system --user-group --home-dir /var/lib/haihong-presales --shell /usr/sbin/nologin haihong-presales

sudo install -d -o root -g haihong-presales -m 0750 \
  /opt/haihong-presales-hub /opt/haihong-presales-hub/releases
sudo install -d -o haihong-presales -g haihong-presales -m 0750 \
  /var/lib/haihong-presales /var/lib/haihong-presales/storage \
  /var/backups/haihong-presales /var/lib/haihong-presales-drills
sudo install -d -o root -g haihong-presales -m 0750 /etc/haihong-presales-hub

release_id="$(git rev-parse --short=12 HEAD)"
release_dir="/opt/haihong-presales-hub/releases/$release_id"
sudo install -d -o root -g haihong-presales -m 0750 "$release_dir"
git archive HEAD | sudo tar -x -C "$release_dir"
sudo cp -a node_modules "$release_dir/node_modules"
sudo chown -R root:haihong-presales "$release_dir"
sudo ln -s "$release_dir" /opt/haihong-presales-hub/current
~~~

最后一行用于首次安装。已有 `current` 的主机按第 6 节切换。SQLite 数据库及其 WAL 文件使用本机持久磁盘，应用只运行一个实例。数据库、附件和备份都位于代码目录之外。

### 2.3 写入正式配置

~~~bash
sudo install -o root -g root -m 0600 \
  "$release_dir/deploy/env.production.example" /etc/haihong-presales-hub/haihong.env
sudoedit /etc/haihong-presales-hub/haihong.env
~~~

模板不随代码分发。首次启动后，由管理员在“模板中心 → 维护人设置”指定维护人，并在系统管理中维护模板分类；维护人在模板中心上传所需模板后直接发布。应用没有必须配置的系统标准模板，也不再从服务器路径自动导入模板。

| 环境变量 | 正式配置或说明 |
|---|---|
| `HH_HOST` / `HH_PORT` | `127.0.0.1` / `4173`，仅由本机代理转发 |
| `HH_LAUNCH_PROFILE` / `HH_DATA_MODE` | `CORE` / `PRODUCTION` |
| `HH_DATABASE_PATH` | `/var/lib/haihong-presales/presales-hub.db` |
| `HH_STORAGE_PATH` | `/var/lib/haihong-presales/storage` |
| `HH_BACKUP_PATH` | `/var/backups/haihong-presales` |
| `HH_SECURE_COOKIE` / `HH_TRUST_PROXY` | `true` / `loopback`，适用于同机 Nginx |
| `HH_SESSION_HOURS` | 默认 8 小时 |
| `HH_BACKUP_HOUR` / `TZ` | 默认每天 02:00，按 `Asia/Shanghai` 执行 |

已有正式配置的升级只核对参数和路径。当前发布版本不需要填写初始密码、Token 或私钥。证书私钥留在运维证书目录。

模板更新统一在模板中心上传新版本。历史已导入的模板、版本和操作记录继续保留并按普通模板维护。旧配置 `HH_QUOTE_STANDARD_TEMPLATE_PATH` 不再使用，可以移除；未配置此项不影响启动。模板文件与数据库中的版本、下载记录须同批备份。

升级后，已有模板分类会按原值进入分类字典，已停用项不会因重复升级而重新启用。新上传直接发布；旧版遗留的未发布文件保留给维护人取回，不会自动发布。若浏览器仍打开旧页面，上传会提示刷新，以免旧页面误将直接发布当作保存草稿。

### 2.4 初始化管理员并安装服务

首次使用全新生产数据库时执行下列命令。设置系统管理员用户名并在终端输入两次强密码。

~~~bash
sudo systemd-run --wait --pty --collect \
  -p User=haihong-presales -p Group=haihong-presales \
  -p WorkingDirectory=/opt/haihong-presales-hub/current \
  -p EnvironmentFile=/etc/haihong-presales-hub/haihong.env \
  /usr/bin/node scripts/init-admin.js --username admin --display-name "系统管理员"

sudo install -m 0644 "$release_dir/deploy/linux/haihong-presales-hub.service.example" \
  /etc/systemd/system/haihong-presales-hub.service
sudo systemctl daemon-reload
sudo systemctl enable --now haihong-presales-hub
sudo systemctl status haihong-presales-hub --no-pager
curl -fsS http://127.0.0.1:4173/api/health
~~~

如需核对运行日志，使用 `sudo journalctl -u haihong-presales-hub -n 100 --no-pager`。

### 2.5 接入 HTTPS

~~~bash
sudo install -m 0644 "$release_dir/deploy/nginx/presales-hub.conf.example" \
  /etc/nginx/conf.d/haihong-presales-hub.conf
sudoedit /etc/nginx/conf.d/haihong-presales-hub.conf
sudo nginx -t
sudo systemctl reload nginx
~~~

将模板域名替换为正式域名，并更新证书和私钥路径。部署前配置好 DNS。公网入口为 443，80 用于 HTTPS 跳转。4173 只监听回环地址，远程管理使用公司允许的来源或 VPN。沿用模板中的登录限流和上传体积配置。Nginx 只代理应用请求，数据目录由应用按会话权限访问。

## 3. 开通账号

1. 通过正式 HTTPS 地址登录系统管理员账号，进入“系统管理”。
2. 创建综合部经理、研发部经理和副总经理账号。售前直属综合部经理时，应保持一名启用的研发部经理，以便系统为一级审批分配审核人。
3. 创建售前账号，逐个关联直属综合部经理。管理员通过公司约定的安全渠道交付初始凭据。系统管理中新建的账号首次登录时必须修改初始密码，改密前无法访问业务数据。
4. 使用各角色分别完成一次登录和权限验收。正式客户和报价数据从验收通过后开始录入。

## 4. 验收步骤

在客户档案的「跟进记录」中，仍有档案维护权限的录入人可编辑自己的沟通方式和要点；日期、客户及关联项目不会被普通编辑改变。管理员可单独更正日期，必须注明原因。档案有权查看者可通过「修改历史」核对原值、新值、操作人和时间。仅编辑内容不刷新未跟进提醒，更正日期后汇总和提醒按有效沟通日期重新计算。

~~~bash
domain='presales.example.com'
curl -fsS "https://$domain/api/health"
curl -fsS "https://$domain/api/runtime"
curl -s -o /dev/null -w '%{http_code}\n' "https://$domain/api/auth/session"
~~~

健康接口应返回 `"ok":true`。运行配置应返回 `CORE` 和 `PRODUCTION`，`enabledModules` 应包含 `survey-records`、`quotes`、`contracts`、`templates`。未登录访问会话接口应返回 `401`。用部署目录中的 `node -p "require('./package.json').version"` 和 `git rev-parse HEAD`（检出目录）分别核对程序版本及交付提交号；仅健康检查成功不能证明代码更新完整。

| 验收人 | 操作与预期 |
|---|---|
| 运维 | HTTPS 证书有效，登录 Cookie 带 `Secure`。服务器监听为 `127.0.0.1:4173`，服务日志可读 |
| 两名售前 | 分别使用虚构客户在验收环境登记。新客户自动归本人，彼此无法打开对方客户或报价 |
| 售前与直属经理 | 为两个客户登记现场拜访和线上沟通，核对日期、方式、要点及登记人。汇总默认展示本周，调整开始和结束日期后核对跟进条数、客户数和权限。沟通方式筛选只提供两种登记方式，点击汇总中的客户可进入其跟进记录 |
| 三类领导 | 都能打开客户与报价管理，读到跨团队客户及其报价 PDF。只有到达本人审批环节的报价出现在“待我审批” |
| 售前与审核人 | 下载标准 Word 模板，上传合规 PDF 并预览。分别验证“关联调研及技术评审”和“新增需求，详细需求已在报价单中说明”两种需求依据，均依次完成一级、二级和终审。退回时保留旧 PDF 和意见，重发形成独立版本 |
| 售前与研发部经理 | 调研选择项目并上传 Word / Excel，固定当次结论和附件发起评审。研发部经理在“待我审批”中查看并确认可行或不可行；普通售前不能查看他人客户的调研 |
| 售前与审核人 | 同项目上传合同，只有该项目生效报价可供送审引用；其他项目报价不可选。验证退回后重新上传、从一级重新审核、历史版本及提交人留痕，并查看引用报价的需求依据 |
| 两名售前与管理员 | 标星只对本人显示，不能借标星查看他人客户；管理员填写变更原因交接客户后，原负责人立即失去该客户及关联文件访问权限。项目阶段独立维护，“合同签订完成”需要明确确认 |
| 审核人 | 悬停长备注可读全文，审批记录各列保持原位。手机端轻触可查看 |
| 管理员 | 重置验收账号密码后，旧会话失效。新密码登录后按提示修改密码 |
| 售前 | 新增和编辑客户都可维护多选行业、自填行业、终端客户及详细地址；不再填写区县、总结、备注，坐标隐藏；上传 PDF 必填研发对接人、研发人天与研发成本，均在审批记录上方展示 |
| 管理员 | 仅在验收库删除客户或报价，列表、原件和待审入口不再可访问，数据库中的原件引用和审批记录仍保留；普通账号没有删除权限 |
| 运维 | 执行一次手工备份和隔离恢复，核对数据库、附件和清单 |

用独立的验收库执行会写数据的流程。首次切到正式空库时核对客户、报价和业务附件均为空，并确认管理员及指定账号可以登录。

## 5. 备份与隔离恢复

手工备份使用与服务相同的生产配置和运行账号。升级前记录备份批次号。每日备份可在“系统管理”核对最近完成时间和状态。

~~~bash
sudo systemd-run --wait --pipe --collect \
  -p User=haihong-presales -p Group=haihong-presales \
  -p WorkingDirectory=/opt/haihong-presales-hub/current \
  -p EnvironmentFile=/etc/haihong-presales-hub/haihong.env \
  /usr/bin/node scripts/backup.js --reason "发布前备份"
~~~

按实际批次名填写路径。每次演练使用一个全新目录，目录在正式数据库目录、附件目录和备份目录之外。

~~~bash
batch_dir='/var/backups/haihong-presales/ACTUAL_BACKUP_BATCH'
drill_dir="/var/lib/haihong-presales-drills/drill-$(date +%Y%m%d-%H%M%S)"

sudo systemd-run --wait --pipe --collect \
  -p User=haihong-presales -p Group=haihong-presales \
  -p WorkingDirectory=/opt/haihong-presales-hub/current \
  -p EnvironmentFile=/etc/haihong-presales-hub/haihong.env \
  /usr/bin/node scripts/restore-backup.js --batch "$batch_dir" --target "$drill_dir"
~~~

成功时控制台显示数据库校验通过、已校验附件数量。备份清单记录文件 SHA-256 和外键检查，模板中心所有版本文件也纳入清单。正式配置作为受限运维资料单独备份。运维按公司要求同步一份备份至异地存储，记录恢复时间和抽查结果。

## 6. 更新与回退

- 用第 2.1 节命令检出目标提交并安装依赖。按第 2.2 节复制到新的版本目录，保留原 `current` 链接、生产配置和旧版本。
- 约定停机窗口，执行 `sudo systemctl stop haihong-presales-hub`，然后用旧版本和正式配置做一次备份。核对批次成功后切换应用目录。
- 在变量 `release_dir` 指向已验收版本时，执行以下命令。重新执行健康检查、角色读写验证和 PDF 预览。

~~~bash
readlink -f /opt/haihong-presales-hub/current
sudo ln -s "$release_dir" /opt/haihong-presales-hub/current.next
sudo mv -Tf /opt/haihong-presales-hub/current.next /opt/haihong-presales-hub/current
sudo systemctl start haihong-presales-hub
~~~

如果只有应用问题且旧版与当前库兼容，可停服后把 `release_dir` 改为上一个版本，按相同方式切回。如果升级影响库结构或附件，先按第 5 节恢复到独立目录，核对数据库和附件，再由运维安排正式切换。正式数据库文件和恢复副本分别保留。

## 7. 常见问题

| 现象 | 检查 |
|---|---|
| Nginx 返回 502 | 检查 systemd 状态、应用监听地址、Node.js 路径及启动日志 |
| 登录后反复回到登录页 | 使用正式 HTTPS 域名，核对 Cookie 的 `Secure` 属性和代理传递的协议 |
| 上传返回 413 | 核对 Nginx 上传限制及应用的单文件 20 MB 上限 |
| 模板中心没有可下载模板 | 由管理员指定维护人、启用分类，再由维护人上传发布；已有模板还须核对是否停用、文件是否在同批存储中 |
| 报价卡在一级审核 | 核对售前直属综合部经理及启用的研发部经理配置 |
| 报价文件价格与登记金额不同 | 2026-12-01 起不再自动比较价格，不因此拦截上传或送审；审核人对照原件核对登记金额。历史审批中的“金额未核对”提示仍保留 |
| 备份状态异常 | 查看最近成功批次及运行日志，完成一次手工备份和隔离恢复 |

PDF 预览由项目内置组件提供。调研记录的 Word 和 Excel 原件查看使用自托管 ONLYOFFICE Docs 文档服务。应用会以只读模式打开当前附件、历史版本或送评快照，用户可通过应用原有权限下载原文件。

- `HH_ONLYOFFICE_URL` 填浏览器能访问的文档服务 HTTPS 源地址。
- `HH_ONLYOFFICE_STORAGE_URL` 填文档服务能访问的本系统 HTTPS 源地址。文档服务只需访问本系统的 `/api/survey-workbook-source/` 文件路径。
- `HH_ONLYOFFICE_JWT_SECRET` 在受限环境配置中填写文档服务使用的同一密钥。启用文档服务的 JWT 请求头鉴权，保留默认 `Authorization` 请求头。将文档服务文件获取网络访问范围限制在售前系统。
- 密钥至少 32 字符，应用和文档服务使用同一密钥；不要把真实值提交到仓库。
- 三项留空时，Word / Excel 均提供系统内置内容预览与原件下载；内容预览不保证 Office 原件的分页、字体、公式显示和复杂版式一致。正式启用原件查看前，用脱敏文档验证 Word 分页及图片，并用脱敏工作簿测试两张以上的工作表、百分比和带前导零的编号，同时验证无权限账号无法查看送评附件。

调研技术评审独立于保存归档。售前发起评审前须上传至少一份调研附件。研发部经理在「调研记录」的「当前状态」选择「待我审批」并应用筛选，再从列表点击「处理审批」。同一窗口可核对送评结论、查看附件，选择「可行」或「不可行」并填写审批备注；风险及前置条件可在备注中说明。研发人天在报价时填写。历史评审保留原结论和已填写的信息。送评结论和附件在提交时固定，原调研可以继续维护。

## 8. 2026-11-24 升级说明

本次没有新依赖或新环境变量。启动时自动为客户补充多选行业、客户群体和删除标记，为报价补充删除标记；旧行业按原文保留，旧报价研发信息允许为空，重新上传时必填。迁移可重复执行，不修改旧密码摘要或审批快照。

后续界面微调将“客户群体”更名为“终端客户”，沿用原存储字段；移除客户表单的区县、总结、备注并隐藏坐标，旧值继续保留。本次微调只更新前端，无需重新迁移数据库。

研发人天的后续更新需同时部署前后端并重启应用：该值必填，与研发对接人、研发成本在同一行填写和展示，内部保存在报价版本元数据内，无需新增数据库列。升级验收应检查小数人天保存、重新上传回显以及送审后快照保留，历史缺失值不补造。客户档案中总结、备注展示已移除，旧数据继续备份。

升级前按第 5 节完成数据库和文件同批备份。研发信息按整数分保存，在内部页面和审批快照展示，不写入上传 PDF。

系统管理员可在客户档案中点击“删除客户”，在报价列表点击“删除”。均使用系统确认框，删除后隐藏全部相关业务入口，磁盘文件和历史记录仍纳入备份。当前没有恢复按钮；误删需要运维在隔离恢复库核对并安排恢复，不能直接删除磁盘归档。

不支持删除标记的旧应用会重新显示被隐藏记录，因此不要把旧版本直接接到升级后的库上回退。需要回退时先在隔离目录验证旧版本与恢复数据，再按第 6 节安排切换。

## 9. 0.2.0 升级注意事项（2026-12-07）

1. 先在独立验收环境检出交付提交，运行 `npm ci` 和 `npm test`。本次新增及更新了 PDF、附件预览等运行依赖，必须按锁文件重新安装；不可只替换 `web/app.js` 或沿用旧 `node_modules`。不得把 Windows 的 SQLite 原生依赖复制到 Linux。
2. 记录旧版本、正式环境配置和当前目录；停止正式应用后，使用旧程序及其原配置执行第 5 节的数据库与附件同批备份，确认成功批次及清单校验。不要以测试库、演练样例或空库覆盖已有正式库。
3. 完整安装新版本后按第 6 节切换。首次启动自动补充表、列和约束，迁移可重复执行；不要手工重建或清空业务表，也不要在生产运行 `seed:demo`、`seed:test-roster`、`seed:map-demo`。
4. 历史客户合作关系按已确认旧阶段初始化；历史项目阶段保留待确认，不能把一个客户的旧阶段复制给全部项目。历史调研和合同无法可靠确定项目时显示“待关联”，由负责人核对补充；原审批快照不被重写。历史报价提交人没有可靠记录时显示“—”，不以创建人冒充。
5. 新上传的调研、报价、合同均须选择所属项目。上传报价和合同可先保存草稿；报价送审可选择同项目调研评审，或选择需求已在报价单中说明。合同送审须引用同项目已生效报价，不再另外要求新建调研。历史“有条件可行”评审保留，引用时仍须确认条件落实。
6. 完成第 4 节角色验收、文件预览与下载，以及一次新版本手工备份和隔离恢复。刷新浏览器后再操作，避免旧页面连接新接口。若出现“接口不存在”，先核对目标端口、`/api/runtime` 模块及运行目录，再检查是否仅更新了前端。
7. 旧版可能不理解新增表、逻辑删除和项目归属；应用目录回切不等于数据回滚。按第 6 节从同一批备份恢复到独立目录验证，再安排正式切换，保留升级后的数据与文件供核对。

本仓库发布不包含本机数据库、客户附件、人员名单、测试截图、演练脚本或真实 `.env`。目标服务器的升级、ONLYOFFICE 对接和真实用户验收由运维执行，不因代码推送成功自动视为完成。

## 10. 0.2.1 升级补充（2026-12-07）

- 模板全部由管理员或指定维护人在模板中心上传发布。新环境不自动创建系统标准模板，旧模板及全部版本继续保留。旧 `HH_QUOTE_STANDARD_TEMPLATE_PATH` 配置已停用，无需在服务器安装原模板文件。
- PDF 预览统一使用现有依赖中的兼容构建，主库与解析脚本须整体更新。更新后重启应用，并关闭旧页面、重新进入；确认 `/vendor/pdfjs/legacy/pdf.mjs` 和 `/vendor/pdfjs/legacy/pdf.worker.mjs` 均能返回 JavaScript。
- 验收时分别在电脑浏览器、手机浏览器及手机微信中打开报价、合同、调研 PDF。预览异常时应出现“打开 PDF 原件”和“下载 PDF”入口，原件权限仍按当前账号校验。缩窄电脑窗口不能替代手机微信实测。

## 11. 0.2.2 邮件通知升级补充（2026-12-07）

- 更新代码与锁文件依赖后新增邮件队列表，默认 `HH_MAIL_ENABLED=false`。开启方式及阿里企业邮示例见[邮件通知配置](approval-email-setup-zh-CN.md)。已有个人资料邮箱继续用于收件，发信凭据仅保存在服务器配置中。
- 启用前先运行 `mail:check` 校验连接、TLS 和认证，再用 `--to` 明确指定一个可核对的邮箱发送测试邮件。参数校验和模拟投递测试不能替代真实邮箱投递验收。
- 开启后验证提交、逐级通过、退回及最终结果的收件人，管理员可通过 `mail:status` 查询投递失败。数据库和邮件队列表同批备份；开启功能不会自动补发开启前未记录的历史审批事件。


## 12. 0.2.3 预览与表单修复（2026-12-08）

先按既有流程完成数据库与文件同批备份，再整体更新到 `v0.2.3`，使用锁文件安装依赖并重启应用，浏览器强制刷新后验证。此版本不新增数据库迁移，不需要删除旧库、附件或重建客户资料。

- 查看及审批中的 PDF：放大窗口后可滚轮缩放或使用缩放按钮，恢复 100% 和还原窗口时，已填写的审批备注应保留。
- 文件下载：入口位于放大按钮旁；多文件可选择，历史版本及审批快照必须下载对应原件。用无权限账号同时检查下载被拒绝。
- 表单：验证客户新增的合作关系和必填提示、历史跟进清空时间的提示，以及创建账号／重置密码的 12 位最短长度校验；无效密码不应撤销已有会话。
- 邮件：沿用目标服务器已有的私有 SMTP 配置，先运行不带 `--to` 的检查，连接和认证通过后再显式指定收件人测试。已有配置、授权码、个人邮箱及本地测试文件不属于代码发布内容。

自动化验证方式见[页面和表单回归检查](ui-verification-zh-CN.md)。浏览器隔离检查不能代替手机微信实机验收、目标服务器部署验收及真实审批邮件通知验收。


## 13. 0.2.4 点击缩放与异步任务修复（2026-12-08）

按既有备份和部署流程整体升级到 `v0.2.4`，保留数据库、附件、持久化挂载及私有配置。本版本不新增数据库迁移。源码部署更新锁文件依赖并重启应用；容器部署按现有镜像／源码挂载方式更新应用，配置变更通过 Compose 重新创建应用容器生效。

- PDF 使用按钮按 10 个百分点调整到 20%–120%，点击比例恢复 100%；页数与按钮位于同一工具栏，普通窗口和放大窗口均可操作。滚轮只滚动阅读，不改变缩放比例。
- 保存中的弹窗暂缓关闭；自动保存会等待最后一版输入，保存失败保留错误提示和内容。
- 服务正常停止会等待 HTTP、在途备份和邮件任务结束后再关库；PDF 解析子进程等待完整结果发送后才断开通道。
- Docker Compose 的邮件参数应写入服务器私有文件并通过应用服务的 `env_file` 或 `environment` 传入容器。具体配置、优先级及仅校验连接的命令见[审批邮件通知配置](approval-email-setup-zh-CN.md)。

升级后检查 PDF 按钮上下限、正常滚动、审批备注保留和保存期间关闭提示。目标服务器的真实通知投递、Office 服务及手机微信预览继续按实际环境验收。

## 14. v1.0.0 升级说明

- 同时更新应用、静态页面、锁文件和文档。已有实例继续使用自己的数据库、附件、备份目录与私有配置，不执行初始化管理员或测试造数命令。
- 相比 v0.2.4，本版为历史报价新增三张表（客户资格、合同凭据、授权处理人），不回填既有业务行。停写后，用当前版本和当前配置备份数据库与附件；在独立目录验证能恢复，试启动新版，抽查历史客户、报价及合同审批记录和附件能正常读取，再切换。
- 在「系统管理 → 历史报价授权」按账号授予开关权限，不扩大客户访问范围。管理员默认仍可操作。客户资格满 24 小时自动关闭，不提醒；未送审版本不可继续使用过期资格，已送审版本仍走原三级审批。
- 送审优先选同项目生效报价。如果没有，具备资格的客户可提交同项目已审批、已对客发出的旧报价凭据。凭据和资格开通信息一同归档；备份清单需要包含历史报价凭据。
- 如果尚无新版业务写入，可按第 6 节评估回退。旧版不能处理新版历史报价送审依据，已经产生新版记录时，不要直接切回旧程序或覆盖新版数据库；先保留新版数据库与附件备份，在独立环境评估兼容和业务差异，由运维再定回退方案。
- 只发布源码或推送标签不会替换正式环境的数据。正式部署仍需核对线上当前版本、备份批次和实际验收。

## 15. v1.0.1 升级说明

- 以 `v1.0.1` 标签对应的完整提交 SHA 为准，整体更新代码和锁文件；先备份当前服务器的数据库和附件，在隔离环境验证恢复后，再按第 6 节切换。现有环境不执行测试造数脚本。
- 从 `v1.0.0` 升级时，应用启动新增空的外部链接配置表，不重写客户、业务记录或审批快照。备份数据库时会包含已保存的链接设置；生产链接需管理员另行配置，网址应适合所有登录用户查看，勿填含个人凭证的地址。
- 核对跟进汇总的可见范围：售前仅看当前负责客户；研发部经理、综合部经理、副总经理和管理员可查看全团队汇总。此变化只适用于汇总，不放开客户档案或编辑权限。启用前确认该范围符合团队要求。
- 验收时，用调研、报价、合同各一组测试记录核对提交、退回、重新提交及各级审批的顺序和退回原因；再核对历史报价凭据仅可新上传 PDF、已有凭据仍可下载、普通合同仍支持 PDF / DOCX。
- 确认报价与合同原件只在窗口内连续阅读、滚到边缘不带动背景；抽查长客户需求和跟进要点换行显示，以及管理员保存链接后普通用户只可打开、不可修改。
- 本次 GitHub 发布不会部署线上，不包含本机数据库、测试记录、备份、私有配置和客户原件。

## 16. v1.1.0 升级说明

- 记录 `v1.1.0` 标签对应的完整提交 SHA。按第 6 节完成数据库和附件同批备份、隔离恢复验证及切换。保留已有私有配置和持久化目录，不执行初始化或演示数据脚本。
- 从 `v1.0.1` 升级时，应用启动会为跟进修改历史新增索引 `followup_revisions_followup_idx`。本次无需新增环境变量。
- 用测试账号核对新用户首次登录改密、负责人选择、客户简称搜索及项目联动。核对跟进修改历史，并用同一份草稿验证 PDF 首次上传和替换。
- 本版未调整审批权限、已引用报价的删除规则、客户交接时的待办归属或审批账号停用规则。旧 PDF 解析异常仍可能影响重传窗口打开。
