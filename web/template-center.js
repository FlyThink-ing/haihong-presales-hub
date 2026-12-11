const labels = { IMPORT: "系统导入", UPLOAD: "上传", EDIT_DRAFT: "修改历史未发布说明", EDIT: "修改资料", PUBLISH: "发布", UPLOAD_AND_PUBLISH: "上传并发布", DOWNLOAD: "下载", DISABLE: "停用", ENABLE: "启用" };
let view = { userId: null, screen: "library", selectedId: null, search: "", category: "", showDisabled: false, eventPage: 1 };

function bytes(size) {
  if (!size) return "—";
  return size >= 1024 * 1024 ? `${(size / 1024 / 1024).toFixed(1)} MB` : `${(size / 1024).toFixed(1)} KB`;
}

export async function renderTemplateCenter(content, helpers) {
  const { state, api, escapeHtml: h, formatTime, openDialog, closeDialog, showToast, confirmInApp, createClientId, customerPageHeading, workspaceFilterHeading, workspaceResultCount } = helpers;
  if (view.userId !== state.user.id) view = { userId: state.user.id, screen: "library", selectedId: null, search: "", category: "", showDisabled: false, eventPage: 1 };
  const list = await api("/api/template-center/templates");
  if (state.page !== "templates") return;
  const maintain = list.canMaintain;
  const actions = `${list.canManageMaintainers ? '<button class="button" data-tc="maintainers">维护人设置</button>' : ""}${maintain ? '<button class="button primary" data-tc="create">+ 上传新模板</button>' : ""}`;
  const header = customerPageHeading("售前协同", "模板中心", "查看和下载团队模板的当前有效版本，保留版本及操作记录。", actions);

  function renderLibrary() {
    const categoryList = [...new Set(list.items.map(item => item.category))].sort((a, b) => a.localeCompare(b, "zh-CN"));
    const entries = list.items.filter(item => (maintain ? view.showDisabled || item.active : true) && (!view.category || item.category === view.category) && (!view.search || `${item.name} ${item.description}`.toLowerCase().includes(view.search.toLowerCase())));
    const rows = entries.map(item => {
      const current = item.currentVersion;
      const stateTag = !item.active ? '<span class="tag">已停用</span>' : current ? '<span class="tag green">已发布</span>' : '<span class="tag orange">历史未发布</span>';
      return `<tr><td data-label="模板"><strong>${h(item.name)}</strong><br><small>${h(item.description || "暂无用途说明")}${current ? `<br>${h(current.originalName)} · ${bytes(current.sizeBytes)}` : ""}</small>${item.hasUpdate && !maintain ? '<br><span class="tag orange">有新版</span>' : ""}</td><td data-label="分类">${h(item.category)}</td><td data-label="状态">${stateTag}</td><td data-label="当前有效版">${current ? `V${current.number}` : "—"}</td><td data-label="发布时间">${current ? formatTime(current.publishedAt) : "—"}</td><td data-label="下载次数">${item.downloadCount}</td><td data-label="操作"><div class="actions"><button class="button small" data-tc="detail" data-id="${h(item.id)}">详情</button>${current && item.active ? `<button class="button small primary" data-tc="download" data-id="${h(item.id)}" data-name="${h(current.originalName)}">下载</button>` : ""}</div></td></tr>`;
    }).join("");
    content.innerHTML = `${header}<section class="card workspace-filter" aria-label="模板筛选">${workspaceFilterHeading("模板筛选", '<button type="button" class="button primary" data-tc="filter">应用筛选</button><button type="button" class="button" data-tc="reset-filter">重置</button>')}<div class="customer-prototype-fields"><div class="field"><label for="tc-search">模板名称或用途</label><input id="tc-search" value="${h(view.search)}" placeholder="搜索模板" /></div><div class="field"><label for="tc-category">分类</label><select id="tc-category"><option value="">全部分类</option>${categoryList.map(c => `<option value="${h(c)}"${c === view.category ? " selected" : ""}>${h(c)}</option>`).join("")}</select></div>${maintain ? `<div class="field"><label for="tc-status">状态</label><select id="tc-status"><option value="active">可用模板</option><option value="all"${view.showDisabled ? " selected" : ""}>全部（含停用）</option></select></div>` : ""}</div></section><section class="card workspace-results">${workspaceResultCount(entries.length, list.items.length, "模板")}<div class="table-wrap"><table class="template-center-table"><thead><tr><th>模板</th><th>分类</th><th>状态</th><th>当前有效版</th><th>发布时间</th><th>下载次数</th><th>操作</th></tr></thead><tbody>${rows}</tbody></table>${entries.length ? "" : '<div class="empty">没有符合条件的模板</div>'}</div></section><p class="template-center-count">共 ${entries.length} 个模板，下载次数包含各版本。</p>`;
  }

  async function renderDetail() {
    let item, events;
    try {
      [item, events] = await Promise.all([
        api(`/api/template-center/templates/${encodeURIComponent(view.selectedId)}`),
        api(`/api/template-center/events?${new URLSearchParams({ templateId: view.selectedId, page: String(view.eventPage) })}`)
      ]);
    } catch (error) { view.screen = "library"; renderLibrary(); showToast(error.message); return; }
    if (state.page !== "templates") return;
    const current = item.currentVersion;
    const versions = item.versions.map(version => {
      const historicalUnpublished = version.status === "DRAFT";
      const status = historicalUnpublished ? '<span class="tag">历史未发布</span>' : version.current ? '<span class="tag green">当前有效</span>' : '<span class="tag">历史版本</span>';
      const controls = version.canDownload && (item.active || maintain)
        ? `<button class="button small" data-tc="download-version" data-id="${h(item.id)}" data-version="${h(version.id)}" data-name="${h(version.originalName)}">${historicalUnpublished ? "取回文件" : version.current ? "下载" : "下载旧版"}</button>`
        : '<span class="template-center-muted">仅供追溯</span>';
      return `<li class="template-center-version"><div><div class="actions"><strong>V${version.number}</strong>${status}</div>${version.note ? `<p>${h(version.note)}</p>` : ""}<small>${h(version.originalName)} · ${bytes(version.sizeBytes)}<br>上传：${h(version.uploadedBy)} · ${formatTime(version.uploadedAt)}${version.publishedAt ? `<br>发布：${h(version.publishedBy)} · ${formatTime(version.publishedAt)} · 下载 ${version.downloadCount} 次` : ""}</small></div><div class="actions">${controls}</div></li>`;
    }).join("");
    const eventRows = events.items.map(event => `<tr><td>${formatTime(event.createdAt)}</td><td>${h(event.actor)}</td><td>${event.versionNumber ? `V${event.versionNumber}` : "—"}</td><td>${h(labels[event.action] || event.action)}</td><td>${h(event.detail || "—")}</td></tr>`).join("");
    const pages = Math.max(1, Math.ceil(events.total / events.pageSize));
    const detailActions = `<button class="button" data-tc="library">返回模板中心</button>${maintain ? `<button class="button" data-tc="edit" data-id="${h(item.id)}">编辑资料</button><button class="button" data-tc="upload-version" data-id="${h(item.id)}" ${item.active ? "" : "disabled"}>上传新版本</button><button class="button" data-tc="toggle" data-id="${h(item.id)}" data-active="${item.active}">${item.active ? "停用" : "重新启用"}</button>` : ""}`;
    content.innerHTML = `${customerPageHeading("模板中心 / 模板详情", item.name, `${h(item.category)} · 累计下载 ${item.downloadCount} 次`, detailActions)}<div class="workspace-detail-split"><section class="card template-center-detail"><div class="template-center-detail-title"><div><div class="actions"><h2>模板信息</h2>${!item.active ? '<span class="tag">已停用</span>' : current ? `<span class="tag green">当前有效 V${current.number}</span>` : '<span class="tag orange">历史未发布</span>'}</div><p>${h(item.description || "暂无用途说明")}</p></div>${current && (item.active || maintain) ? `<button class="button primary" data-tc="download" data-id="${h(item.id)}" data-name="${h(current.originalName)}">下载当前有效版</button>` : ""}</div></section><section class="card template-center-detail"><div class="card-head"><h2>版本历史</h2></div><ul class="template-center-versions">${versions || '<li class="empty">暂无版本</li>'}</ul></section></div><section class="card template-center-detail section-gap"><div class="card-head"><h2>${maintain ? "操作记录" : "我的下载记录"}</h2></div><div class="table-wrap"><table class="template-center-table"><thead><tr><th>时间</th><th>操作人</th><th>版本</th><th>操作</th><th>说明</th></tr></thead><tbody>${eventRows}</tbody></table>${eventRows ? "" : '<div class="empty">暂无记录</div>'}</div><div class="template-center-pagination"><span>共 ${events.total} 条 · 第 ${events.page} / ${pages} 页</span><div class="actions"><button class="button small" data-tc="event-prev" ${events.page <= 1 ? "disabled" : ""}>上一页</button><button class="button small" data-tc="event-next" ${events.page >= pages ? "disabled" : ""}>下一页</button></div></div><p class="template-center-count">下载记录表示服务端已准备文件；无法确认浏览器是否保存成功或文件是否被使用。</p></section>`;
  }

  async function refresh() { await renderTemplateCenter(content, helpers); }

  async function download(id, name, versionId) {
    const prefix = `/api/template-center/templates/${encodeURIComponent(id)}`;
    const url = versionId ? `${prefix}/versions/${encodeURIComponent(versionId)}/download` : `${prefix}/download`;
    const response = await fetch(url, { credentials: "same-origin" });
    if (!response.ok) { const error = await response.json().catch(() => ({})); throw new Error(error.error?.message || "下载失败，请刷新后重试"); }
    const contentName = response.headers.get("Content-Disposition")?.match(/filename\*=UTF-8''([^;]+)/i)?.[1];
    if (contentName) { try { name = decodeURIComponent(contentName); } catch { /* retain displayed filename */ } }
    const blobUrl = URL.createObjectURL(await response.blob());
    const link = document.createElement("a");
    link.href = blobUrl; link.download = name || "模板文件"; document.body.append(link); link.click(); link.remove();
    setTimeout(() => URL.revokeObjectURL(blobUrl), 1000);
    await refresh();
  }

  function categoryOptions(categories, current = "") {
    const legacy = current && !categories.some(category => category.value === current);
    return `<option value="">请选择分类</option>${legacy ? `<option value="${h(current)}" selected>${h(current)}（已停用，保留原分类）</option>` : ""}${categories.map(category => `<option value="${h(category.value)}"${category.value === current ? " selected" : ""}>${h(category.value)}</option>`).join("")}`;
  }

  async function openUpload(item = null) {
    const categories = item ? [] : (await api("/api/template-center/categories")).items;
    const requestKey = createClientId();
    const title = item ? `上传新版本 · ${item.name}` : "上传新模板";
    const metadata = item ? "" : `<div class="field"><label class="required" for="tc-name">模板名称</label><input id="tc-name" maxlength="100" /></div><div class="field"><label class="required" for="tc-upload-category">分类</label><select id="tc-upload-category">${categoryOptions(categories)}</select>${categories.length ? "" : '<small>请管理员在系统管理中新增并启用模板分类。</small>'}</div><div class="field full"><label for="tc-description">用途说明</label><textarea id="tc-description" maxlength="1000"></textarea></div>`;
    const updateNote = item ? '<div class="field full"><label class="required" for="tc-note">本次更新说明</label><textarea id="tc-note" maxlength="1000"></textarea></div>' : "";
    openDialog(title, `<div class="form-grid">${metadata}<div class="field full"><div class="field-label-row"><label class="required" for="tc-file">模板文件</label><details class="field-hint"><summary aria-label="查看模板文件提示">?</summary><span class="field-hint-content">支持 DOCX、XLSX、PPTX、PDF，单个文件不超过 20 MB。</span></details></div><input id="tc-file" type="file" accept=".docx,.xlsx,.pptx,.pdf" /></div>${updateNote}</div><div class="notice">上传后直接发布，团队成员可下载当前有效版。</div>`, {
      submitLabel: "上传并发布", wide: true, onSubmit: async () => {
        const file = document.querySelector("#tc-file").files[0];
        if (!file) throw new Error("请选择模板文件");
        if (file.size > 20 * 1024 * 1024) throw new Error("模板文件不能超过 20 MB");
        const form = new FormData();
        form.append("file", file);
        form.append("publishMode", "DIRECT");
        form.append("requestKey", requestKey);
        if (item) {
          const note = document.querySelector("#tc-note").value.trim();
          if (!note) throw new Error("请填写本次更新说明");
          form.append("note", note);
        } else {
          const name = document.querySelector("#tc-name").value.trim();
          const category = document.querySelector("#tc-upload-category").value;
          if (!name || !category) throw new Error("请填写模板名称并选择分类");
          form.append("name", name); form.append("category", category); form.append("description", document.querySelector("#tc-description").value.trim());
        }
        const saved = await api(item ? `/api/template-center/templates/${encodeURIComponent(item.id)}/versions` : "/api/template-center/templates", { method: "POST", body: form });
        closeDialog(); view.selectedId = saved.id; view.screen = "detail"; view.eventPage = 1;
        try { await refresh(); } catch { showToast("模板已发布，页面刷新失败，请重新进入模板中心查看"); return; }
        showToast(item ? "新版本已发布" : "模板已发布");
      }
    });
  }

  async function openEdit(item) {
    const categories = (await api("/api/template-center/categories")).items;
    openDialog("编辑模板资料", `<div class="field"><label class="required" for="tc-name">模板名称</label><input id="tc-name" maxlength="100" value="${h(item.name)}" /></div><div class="field"><label class="required" for="tc-upload-category">分类</label><select id="tc-upload-category">${categoryOptions(categories, item.category)}</select></div><div class="field"><label for="tc-description">用途说明</label><textarea id="tc-description" maxlength="1000">${h(item.description)}</textarea></div>`, { onSubmit: async () => {
      await api(`/api/template-center/templates/${encodeURIComponent(item.id)}`, { method: "PATCH", body: JSON.stringify({ name: document.querySelector("#tc-name").value, category: document.querySelector("#tc-upload-category").value, description: document.querySelector("#tc-description").value }) });
      closeDialog(); await refresh(); showToast("模板资料已更新");
    } });
  }

  async function openMaintainers() {
    const result = await api("/api/template-center/maintainers");
    openDialog("模板维护人设置", `<div class="notice">管理员自动拥有维护权限。可为启用中的其他账号指定或取消模板维护权限。</div><div class="table-wrap"><table><thead><tr><th>姓名 / 账号</th><th>状态</th><th>模板维护权限</th></tr></thead><tbody>${result.items.map(user => `<tr><td>${h(user.displayName)}<br><small>${h(user.username)}</small></td><td>${user.active ? "已启用" : "已停用"}</td><td>${user.admin ? "管理员（默认拥有）" : `<label><input type="checkbox" data-tc-maintainer="${h(user.id)}" ${user.assigned ? "checked" : ""} ${!user.active && !user.assigned ? "disabled" : ""} /> ${user.assigned ? "已指定" : "指定为维护人"}</label>`}</td></tr>`).join("")}</tbody></table></div>`, { wide: true });
    document.querySelector(".dialog-body").addEventListener("change", async event => {
      const input = event.target.closest("[data-tc-maintainer]"); if (!input) return;
      input.disabled = true;
      try { await api(`/api/template-center/maintainers/${encodeURIComponent(input.dataset.tcMaintainer)}`, { method: "PUT", body: JSON.stringify({ assigned: input.checked }) }); input.nextSibling.textContent = input.checked ? " 已指定" : " 指定为维护人"; showToast("模板维护权限已更新"); }
      catch (error) { input.checked = !input.checked; showToast(error.message); }
      finally { input.disabled = false; }
    });
  }

  content.onclick = async event => {
    const button = event.target.closest("[data-tc]");
    if (!button || button.disabled) return;
    const action = button.dataset.tc;
    button.disabled = true;
    try {
      if (action === "library") { view.screen = "library"; view.selectedId = null; await refresh(); }
      if (action === "detail") { view.selectedId = button.dataset.id; view.screen = "detail"; view.eventPage = 1; await refresh(); }
      if (action === "filter") { view.search = content.querySelector("#tc-search").value.trim(); view.category = content.querySelector("#tc-category").value; view.showDisabled = content.querySelector("#tc-status")?.value === "all"; await refresh(); }
      if (action === "reset-filter") { view.search = ""; view.category = ""; view.showDisabled = false; await refresh(); }
      if (action === "event-prev" || action === "event-next") { view.eventPage += action === "event-prev" ? -1 : 1; await refresh(); }
      if (action === "create") await openUpload();
      if (action === "maintainers") await openMaintainers();
      if (action === "upload-version" || action === "edit") { const item = await api(`/api/template-center/templates/${encodeURIComponent(button.dataset.id)}`); if (action === "upload-version") await openUpload(item); else await openEdit(item); }
      if (action === "download" || action === "download-version") await download(button.dataset.id, button.dataset.name, action === "download-version" ? button.dataset.version : null);
      if (action === "toggle") {
        const active = button.dataset.active === "true";
        if (await confirmInApp({ title: active ? "停用模板" : "启用模板", message: active ? "停用后成员无法下载，历史文件和记录仍保留。" : "启用后成员可下载当前有效版。", confirmLabel: active ? "停用" : "启用", danger: active })) {
          await api(`/api/template-center/templates/${encodeURIComponent(button.dataset.id)}/status`, { method: "PATCH", body: JSON.stringify({ active: !active }) }); await refresh(); showToast(active ? "模板已停用" : "模板已启用");
        }
      }
    } catch (error) { showToast(error.message); }
    finally { if (button.isConnected) button.disabled = false; }
  };
  if (view.screen === "detail") await renderDetail();
  else renderLibrary();
}
