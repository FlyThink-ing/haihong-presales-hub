# 海弘售前协同管理系统

**Haihong Presales Hub** · 面向软件售前团队的客户与项目协作工作台

[![Version](https://img.shields.io/github/v/tag/FlyThink-ing/haihong-presales-hub?label=version)](https://github.com/FlyThink-ing/haihong-presales-hub/tags)
![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A522.13.0-339933?logo=nodedotjs&logoColor=white)
![SQLite](https://img.shields.io/badge/database-SQLite-003B57?logo=sqlite&logoColor=white)

[快速开始](#快速开始) · [部署与升级](#部署与升级) · [开发](#开发) · [文档](#文档) · [更新记录](CHANGELOG.md)

将客户档案、项目进展、现场调研、报价与合同放在同一个工作台中。售前围绕项目推进业务，审核人查看当次送审资料，团队通过版本和审批记录追溯每次业务的来龙去脉。

## 核心能力

| 能力 | 解决什么问题 |
| --- | --- |
| 客户与项目 | 集中维护客户档案；一个客户的多个项目分别推进，支持个人标星和负责人交接。 |
| 跟进协作 | 登记现场拜访与线上沟通，按周汇总，并按客户、日期或关键词查找记录。未成交客户满 7 个中国自然日未跟进时，站内提醒当前负责人。 |
| 调研与评审 | 归档 Word / Excel 调研资料，登记结论，由研发部经理评估技术可行性。 |
| 报价与合同 | 上传文件、在线预览、三级审批；合同优先关联同项目的生效报价。已对客发出的历史报价可经客户资格授权提交凭据，原三级审批不变。 |
| 模板与版本 | 统一发布和下载模板，保留业务原件、历史版本、实际送审人及审批意见。 |
| 权限与备份 | 按客户归属及岗位职责控制访问，交接后权限随之调整；数据库与附件同批备份。 |
| 审批邮件 | 提交提醒当前审批人，逐级流转提醒下一环节，最终结果通知实际送审人；管理员配置发信邮箱后启用。 |

文件查看窗口统一提供相邻的“下载”和“放大 / 还原”操作；多份文件可从下载菜单选择。PDF 页数栏同时提供缩小、比例重置和放大按钮，范围为 20%–120%，每次增减 10 个百分点，点击比例可恢复 100%；滚轮用于正常滚动阅读。

## 业务如何串起来

客户是资料归属主体，项目是业务推进单元；调研、报价和合同分别关联到具体项目。

![业务流程：客户档案关联项目，项目选择调研评审或报价单中的详细需求作为依据，报价审批后关联同项目合同审批。](docs/assets/workflow.svg)

调研按需求选择：已有调研时引用同项目技术评审；新增需求已在报价 PDF 中说明时，可直接以报价单为需求依据。两种方式都经过**研发部经理 → 综合部经理 → 副总经理**审批。实际签约后，再由负责人确认项目的签约阶段。

历史报价资格由管理员或在「系统管理 → 历史报价授权」中指定的处理人从客户档案开启。只对该客户生效，满 24 小时自动关闭；系统报价优先，凭据随合同版本归档。

## 快速开始

以下步骤用于**全新本地环境**。需要安装 Git、**Node.js 22.13.0 或更高版本**及 npm。

```bash
git clone https://github.com/FlyThink-ing/haihong-presales-hub.git
cd haihong-presales-hub
npm ci
cp .env.example .env
npm run init-admin -- --username admin --display-name "系统管理员"
npm start
```

初始化时按终端提示设置管理员密码（至少 12 位，输入不显示）。启动后打开 **<http://127.0.0.1:4173>**，使用刚创建的账号登录。

Windows PowerShell 中若 `npm.ps1` 受执行策略限制，将命令中的 `npm` 换成 `npm.cmd` 即可。

示例配置采用 `CORE` 功能范围和 `TEST` 数据模式，创建本地空业务库。首次登录后，按[账号开通步骤](docs/external-deployment-handoff-zh-CN.md#3-开通账号)建立团队账号，由管理员指定模板维护人，再在模板中心上传发布所需模板。

## 部署与升级

采用 **Node.js + Express + SQLite** 单实例部署，前端使用原生 JavaScript，由同一应用提供页面，无需单独构建。仓库提供 Linux systemd 与 Nginx 配置示例。

- **首次部署**：按[部署交接文档](docs/external-deployment-handoff-zh-CN.md)配置生产数据目录、运行账号、HTTPS 和每日备份。
- **更新已有实例**：先完成数据库与附件同批备份，再整体更新代码及依赖。迁移、核验和回退步骤见 [v1.1.0 升级说明](docs/external-deployment-handoff-zh-CN.md#16-v110-升级说明)。
- **Office 原件查看**：Word / Excel 默认提供内容预览；需要查看原始分页与版式时，可按部署文档接入自托管 ONLYOFFICE Docs。

本地默认数据位于 `data/`，业务文件位于 `storage/`，备份位于 `backups/`；生产环境通过 `.env` 指定独立持久目录。真实配置、业务数据库和附件均不进入代码仓库。

## 开发

```bash
npm run dev   # 监听服务端文件变化并重启
npm test      # 运行自动化测试
```

```text
server/   Express API、业务流程、权限与 SQLite 数据结构
web/      正式应用的页面、样式与交互
tests/    业务、权限、接口及界面逻辑测试
scripts/  管理员初始化、备份与维护脚本
deploy/   生产环境、systemd 与 Nginx 配置示例
docs/     业务规则、部署交接及开发说明
```

正式应用从 `server/index.js` 启动，页面位于 `web/`。[早期参考原型](docs/legacy-prototype/index.html) 已单独归档，可直接在浏览器中打开，不参与正式运行或部署。

## 版本管理

每次交付项目更新时，按语义化版本同步更新 `package.json`、`package-lock.json` 和 [更新记录](CHANGELOG.md)。验证通过后，将 `vX.Y.Z` 标签打在对应的发布提交上；不移动已发布的标签。部署时同时记录标签与完整提交 SHA。

## 文档

| 我想了解 | 阅读 |
| --- | --- |
| 安装、部署、升级、备份与回退 | [部署交接](docs/external-deployment-handoff-zh-CN.md) |
| 客户标星、合作关系与项目阶段 | [客户与项目说明](docs/customer-focus-and-project-stages-zh-CN.md) |
| 报价上传、检查和需求依据 | [报价流程说明](docs/quote-document-review-implementation-zh-CN.md) |
| 业务范围和权限规则 | [需求说明](docs/requirements-zh-CN.md) |
| 技术结构与实现约定 | [开发说明](docs/development-zh-CN.md) |
| 版本变化 | [更新记录](CHANGELOG.md) |
| 审批邮件、阿里企业邮与发送状态 | [邮件通知配置](docs/approval-email-setup-zh-CN.md) |
