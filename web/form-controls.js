const fieldSelector = 'input:is([type="date"], [type="datetime-local"])';
const calendarIcon = '<svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="5.5" width="17" height="15" rx="3"/><path d="M7.5 3.5v4m9-4v4m-13 2.5h17m-12 4h2m3 0h2m-7 3h2"/></svg>';
const pad = value => String(value).padStart(2, "0");
const isoDay = day => String(day.getUTCFullYear()).padStart(4, "0") + "-" + pad(day.getUTCMonth() + 1) + "-" + pad(day.getUTCDate());
function dayAt(year, month, day = 1) {
  // Use UTC only for calendar arithmetic. Actual form values remain local wall-clock strings.
  const date = new Date(0);
  date.setUTCFullYear(year, month, day);
  return date;
}
function fieldLabel(input) {
  return input.getAttribute("aria-label") || input.labels?.[0]?.textContent.trim() || input.closest(".field")?.querySelector("label")?.textContent.trim() || "";
}

if (typeof HTMLElement.prototype.showPopover === "function") {
  const selector = "select[data-select-search]:not([multiple])";
  const panel = document.createElement("div");
  panel.className = "select-search-panel";
  panel.setAttribute("popover", "auto");
  panel.innerHTML = `<input type="search" class="select-search-input" role="combobox" aria-expanded="false" aria-autocomplete="list" aria-controls="select-search-options" autocomplete="off" />
    <div class="select-search-options" id="select-search-options" role="listbox"></div><p class="select-search-empty" role="status"></p>`;
  const search = panel.querySelector("input");
  const list = panel.querySelector("[role=listbox]");
  const empty = panel.querySelector("[role=status]");
  const triggers = new WeakMap();
  const normalize = value => value.normalize("NFKC").toLowerCase().trim();
  let active;
  let results = [];
  let cursor = -1;

  function position() {
    if (!active || !panel.matches(":popover-open")) return;
    const rect = active.trigger.getBoundingClientRect();
    const viewport = window.visualViewport;
    const left = viewport?.offsetLeft ?? 0;
    const top = viewport?.offsetTop ?? 0;
    const width = viewport?.width ?? document.documentElement.clientWidth;
    const bottom = top + (viewport?.height ?? window.innerHeight);
    if (!rect.height || rect.bottom < top || rect.top > bottom) {
      panel.hidePopover();
      return;
    }
    const panelWidth = Math.min(Math.max(rect.width, 240), width - 16);
    const below = bottom - rect.bottom - 14;
    const above = rect.top - top - 14;
    panel.style.width = `${panelWidth}px`;
    panel.style.left = `${Math.max(left + 8, Math.min(rect.left, left + width - panelWidth - 8))}px`;
    panel.style.maxHeight = `${Math.max(0, bottom - top - 16)}px`;
    const showAbove = panel.offsetHeight > below && above > below;
    panel.style.maxHeight = `${Math.max(0, showAbove ? above : below)}px`;
    panel.style.top = `${showAbove ? rect.top - panel.offsetHeight - 6 : rect.bottom + 6}px`;
  }

  function highlight(index) {
    list.children[cursor]?.classList.remove("is-active");
    cursor = index;
    const item = list.children[cursor];
    if (!item) {
      search.removeAttribute("aria-activedescendant");
      return;
    }
    item.classList.add("is-active");
    search.setAttribute("aria-activedescendant", item.id);
    if (item.offsetTop < list.scrollTop) list.scrollTop = item.offsetTop;
    else if (item.offsetTop + item.offsetHeight > list.scrollTop + list.clientHeight) {
      list.scrollTop = item.offsetTop + item.offsetHeight - list.clientHeight;
    }
  }

  function render() {
    const { select } = active;
    const words = normalize(search.value).split(/\s+/).filter(Boolean);
    results = Array.from(select.options).filter(option => {
      if (option.matches(":disabled, [hidden], optgroup[hidden] option")) return false;
      const text = normalize(`${option.label} ${option.dataset.searchAlias || ""}`);
      return words.every(word => text.includes(word));
    });
    const items = results.map((option, index) => {
      const item = document.createElement("div");
      item.id = `select-search-option-${index}`;
      item.dataset.index = index;
      item.setAttribute("role", "option");
      item.setAttribute("aria-selected", String(option.selected));
      item.textContent = option.label;
      return item;
    });
    list.replaceChildren(...items);
    list.scrollTop = 0;
    empty.textContent = results.length ? "" : words.length ? "没有找到匹配项" : "暂无可选项";
    cursor = -1;
    position();
    const selected = results.indexOf(select.selectedOptions[0]);
    highlight(results.length ? (words.length ? 0 : Math.max(0, selected)) : -1);
  }

  function sync(select) {
    const trigger = triggers.get(select);
    if (!trigger) return;
    const label = fieldLabel(select) || "选择选项";
    const current = select.selectedOptions[0]?.label;
    trigger.setAttribute("aria-label", current ? `${label}：${current}` : label);
    trigger.disabled = select.matches(":disabled");
    if (active?.select !== select || !panel.matches(":popover-open")) return;
    if (trigger.disabled || !trigger.getClientRects().length) panel.hidePopover();
    else render();
  }

  function close(restoreFocus) {
    const trigger = active?.trigger;
    if (panel.matches(":popover-open")) panel.hidePopover();
    if (restoreFocus) trigger?.focus({ preventScroll: true });
  }

  function choose(option) {
    if (!active || !option || option.closest("select") !== active.select || option.matches(":disabled, [hidden], optgroup[hidden] option")) return;
    const { select } = active;
    close(true);
    if (select.matches(":disabled") || option.selected) return;
    select.selectedIndex = option.index;
    select.dispatchEvent(new Event("input", { bubbles: true }));
    select.dispatchEvent(new Event("change", { bubbles: true }));
  }

  function show(select, trigger) {
    if (active?.select === select && panel.matches(":popover-open")) return close(true);
    close(false);
    panel.remove();
    trigger.after(panel);
    active = { select, trigger };
    search.value = "";
    search.placeholder = select.dataset.selectSearch || "搜索选项";
    search.setAttribute("aria-label", search.placeholder);
    search.setAttribute("aria-expanded", "true");
    list.setAttribute("aria-label", fieldLabel(select) || "可选项");
    trigger.setAttribute("aria-expanded", "true");
    panel.showPopover({ source: trigger });
    render();
    search.focus({ preventScroll: true });
  }

  panel.addEventListener("beforetoggle", event => {
    if (event.newState !== "closed") return;
    active?.trigger.setAttribute("aria-expanded", "false");
    search.setAttribute("aria-expanded", "false");
    search.removeAttribute("aria-activedescendant");
    active = null;
  });
  search.addEventListener("input", event => {
    event.stopPropagation();
    if (active) render();
  });
  search.addEventListener("change", event => event.stopPropagation());
  search.addEventListener("keydown", event => {
    if (!active || event.isComposing || event.keyCode === 229) return;
    if (event.key === "Tab") { close(true); return; }
    if (event.key === "Enter") {
      event.preventDefault();
      choose(results[cursor]);
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (results.length) highlight(Math.max(0, Math.min(results.length - 1, cursor + (event.key === "ArrowDown" ? 1 : -1))));
    }
  });
  list.addEventListener("click", event => {
    const item = event.target.closest("[data-index]");
    if (item) choose(results[Number(item.dataset.index)]);
  });
  document.addEventListener("keydown", event => {
    if (!active || !panel.matches(":popover-open") || event.key !== "Escape") return;
    event.stopPropagation();
    if (event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    close(true);
  }, true);
  document.addEventListener("scroll", event => { if (!panel.contains(event.target)) position(); }, true);
  window.addEventListener("resize", position);
  window.visualViewport?.addEventListener("resize", position);
  window.visualViewport?.addEventListener("scroll", position);

  function enhance(select) {
    if (triggers.has(select)) return;
    const wrapper = document.createElement("div");
    wrapper.className = "select-search-control";
    const trigger = document.createElement("button");
    trigger.type = "button";
    trigger.className = "select-search-trigger";
    trigger.setAttribute("aria-haspopup", "listbox");
    trigger.setAttribute("aria-expanded", "false");
    triggers.set(select, trigger);
    select.before(wrapper);
    wrapper.append(select, trigger);
    select.tabIndex = -1;
    select.setAttribute("aria-hidden", "true");
    trigger.addEventListener("click", () => show(select, trigger));
    trigger.addEventListener("keydown", event => {
      if (!["ArrowDown", "ArrowUp"].includes(event.key)) return;
      event.preventDefault();
      show(select, trigger);
    });
    select.addEventListener("focus", () => trigger.focus());
    select.addEventListener("change", () => sync(select));
    sync(select);
  }

  const observe = new MutationObserver(records => {
    const changed = new Set();
    for (const { target, addedNodes } of records) {
      if (panel.contains(target)) continue;
      const select = target.closest?.(selector);
      if (select) changed.add(select);
      for (const node of addedNodes) {
        if (!(node instanceof Element) || !node.isConnected || node === panel) continue;
        if (node.matches(selector)) enhance(node);
        else node.querySelectorAll(selector).forEach(enhance);
      }
    }
    for (const select of changed) if (select.isConnected) sync(select);
    if (active && !active.trigger.isConnected) {
      active.trigger.setAttribute("aria-expanded", "false");
      close(false);
      active = null;
    }
  });
  for (const root of document.querySelectorAll("#root, #dialog-root")) {
    root.querySelectorAll(selector).forEach(enhance);
    observe.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ["disabled", "hidden", "selected", "label"] });
  }
}

if (typeof HTMLElement.prototype.showPopover === "function" && CSS.supports("selector(input::-webkit-calendar-picker-indicator)")) {
  let active;
  const panel = document.createElement("div");
  panel.id = "hh-date-panel";
  panel.className = "date-panel";
  panel.setAttribute("popover", "auto");
  panel.setAttribute("role", "dialog");
  panel.innerHTML = '<div class="date-panel-header"><button class="date-nav" type="button" data-date-prev aria-label="上个月">‹</button><input class="date-year" type="number" min="1" max="9999" step="1" aria-label="年份"><select class="date-month" aria-label="月份"></select><button class="date-nav" type="button" data-date-next aria-label="下个月">›</button></div>' +
    '<div class="date-week" aria-hidden="true"><span>一</span><span>二</span><span>三</span><span>四</span><span>五</span><span>六</span><span>日</span></div><div class="date-days" role="group" aria-label="选择日期"></div>' +
    '<div class="date-clock"><span>时间</span><input class="date-hour" type="number" min="0" max="23" step="1" aria-label="小时" placeholder="时"><span aria-hidden="true">:</span><input class="date-minute" type="number" min="0" max="59" step="1" aria-label="分钟" placeholder="分"></div>' +
    '<span class="date-error" role="status"></span><div class="date-panel-footer"><button type="button" data-date-today>今天</button><button type="button" data-date-clear>清空</button><button class="date-apply" type="button">确定</button></div>';

  const el = selector => panel.querySelector(selector);
  const yearInput = el(".date-year");
  const monthSelect = el(".date-month");
  const dayGrid = el(".date-days");
  const hourInput = el(".date-hour");
  const minuteInput = el(".date-minute");
  const error = el(".date-error");
  const apply = el(".date-apply");
  const clear = el("[data-date-clear]");
  const prev = el("[data-date-prev]");
  const next = el("[data-date-next]");
  for (let i = 1; i <= 12; i++) monthSelect.add(new Option(i + " 月", i - 1));
  const open = () => active && panel.matches(":popover-open");

  function place() {
    if (!open()) return;
    if (!active.button.isConnected || active.input.matches(":disabled, :read-only") || !active.button.getClientRects().length) {
      panel.hidePopover();
      return;
    }
    const rect = active.button.parentElement.getBoundingClientRect();
    const viewport = window.visualViewport;
    const left = viewport?.offsetLeft ?? 0;
    const top = viewport?.offsetTop ?? 0;
    const right = left + (viewport?.width ?? document.documentElement.clientWidth);
    const bottom = top + (viewport?.height ?? window.innerHeight);
    if (rect.bottom < top || rect.top > bottom || rect.right < left || rect.left > right) {
      panel.hidePopover();
      return;
    }
    panel.style.maxHeight = Math.max(0, bottom - top - 16) + "px";
    panel.style.maxWidth = Math.max(0, right - left - 16) + "px";
    const width = panel.offsetWidth;
    const height = panel.offsetHeight;
    const below = rect.bottom + 7;
    const above = rect.top - height - 7;
    panel.style.left = Math.max(left + 8, Math.min(rect.left, right - width - 8)) + "px";
    panel.style.top = (below + height <= bottom - 8 ? below : above >= top + 8 ? above : Math.max(top + 8, bottom - height - 8)) + "px";
  }

  function render(focusDay = false) {
    const { year, month, selected, cursor, today } = active;
    yearInput.value = year;
    monthSelect.value = month;
    prev.disabled = year === 1 && month === 0;
    next.disabled = year === 9999 && month === 11;
    const leading = (dayAt(year, month).getUTCDay() + 6) % 7;
    const count = dayAt(year, month + 1, 0).getUTCDate();
    const fragment = document.createDocumentFragment();
    let focusTarget;
    for (let i = 0; i < 42; i++) {
      const day = i - leading + 1;
      if (day < 1 || day > count) {
        fragment.append(document.createElement("span"));
        continue;
      }
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = day;
      button.dataset.dateDay = day;
      button.tabIndex = day === cursor ? 0 : -1;
      const iso = isoDay(dayAt(year, month, day));
      button.setAttribute("aria-label", year + "年" + (month + 1) + "月" + day + "日");
      button.setAttribute("aria-pressed", String(iso === selected));
      if (iso === today) button.setAttribute("aria-current", "date");
      if (day === cursor) focusTarget = button;
      fragment.append(button);
    }
    dayGrid.replaceChildren(fragment);
    if (focusDay) focusTarget?.focus({ preventScroll: true });
    place();
  }

  function display(date, focusDay = false) {
    if (date.getUTCFullYear() < 1 || date.getUTCFullYear() > 9999) return;
    active.year = date.getUTCFullYear();
    active.month = date.getUTCMonth();
    active.cursor = date.getUTCDate();
    render(focusDay);
  }

  function commit(value) {
    const { input, button } = active;
    if (!input.isConnected || input.matches(":disabled, :read-only")) { panel.hidePopover(); return; }
    if (value) {
      const probe = input.cloneNode();
      probe.value = value;
      if (!probe.value || !probe.validity.valid) {
        error.textContent = "请选择符合此字段要求的日期" + (active.timed ? "和时间。" : "。");
        place();
        return;
      }
    } else if (input.required) return;
    // Use the existing input, preserving validation, the request payload and app listeners.
    const changed = input.value !== value;
    panel.hidePopover();
    button.focus({ preventScroll: true });
    if (changed) {
      input.value = value;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("change", { bubbles: true }));
    }
  }

  function pick(iso, focusDay = false) {
    error.textContent = "";
    if (!active.timed) { commit(iso); return; }
    active.selected = iso;
    apply.disabled = false;
    const [year, month, day] = iso.split("-").map(Number);
    display(dayAt(year, month - 1, day), focusDay);
  }

  function confirmTime() {
    if (!active?.selected) return;
    if (!hourInput.value || !minuteInput.value || !hourInput.validity.valid || !minuteInput.validity.valid) {
      error.textContent = "请输入有效的小时（0–23）和分钟（0–59）。";
      (!hourInput.value || !hourInput.validity.valid ? hourInput : minuteInput).focus();
      place();
      return;
    }
    const time = "T" + pad(hourInput.valueAsNumber) + ":" + pad(minuteInput.valueAsNumber);
    const suffix = active.input.value.slice(10, 16) === time ? active.input.value.slice(16) : "";
    commit(active.selected + time + suffix);
  }

  function show(input, button) {
    if (input.matches(":disabled, :read-only")) return;
    if (open()) {
      const wasSame = active.button === button;
      panel.hidePopover();
      if (wasSame) return;
    }
    const todayLocal = new Date();
    const today = isoDay(dayAt(todayLocal.getFullYear(), todayLocal.getMonth(), todayLocal.getDate()));
    const date = input.value.split("T")[0];
    const [year, month, day] = (date || today).split("-").map(Number);
    const timed = input.type === "datetime-local";
    active = { input, button, today, timed, selected: date, year, month: month - 1, cursor: day };
    el(".date-clock").hidden = !timed;
    apply.hidden = !timed;
    apply.disabled = !date;
    clear.hidden = input.required;
    hourInput.value = input.value.slice(11, 13);
    minuteInput.value = input.value.slice(14, 16);
    error.textContent = "";
    panel.setAttribute("aria-label", button.getAttribute("aria-label"));
    (input.closest(".dialog") || document.body).append(panel);
    button.setAttribute("aria-controls", panel.id);
    button.setAttribute("aria-expanded", "true");
    panel.style.top = "8px";
    panel.style.left = "8px";
    render();
    panel.showPopover({ source: button });
    place();
    dayGrid.querySelector('[tabindex="0"]')?.focus({ preventScroll: true });
  }

  panel.addEventListener("beforetoggle", event => {
    if (event.newState === "closed") {
      active?.button.setAttribute("aria-expanded", "false");
      active = null;
    }
  });
  prev.addEventListener("click", () => active && display(dayAt(active.year, active.month - 1)));
  next.addEventListener("click", () => active && display(dayAt(active.year, active.month + 1)));
  function switchMonth() {
    if (!active) return;
    const year = yearInput.valueAsNumber;
    if (!Number.isInteger(year) || year < 1 || year > 9999) { yearInput.value = active.year; return; }
    display(dayAt(year, Number(monthSelect.value)));
  }
  yearInput.addEventListener("change", switchMonth);
  monthSelect.addEventListener("change", switchMonth);
  dayGrid.addEventListener("click", event => {
    const day = event.target.closest("[data-date-day]")?.dataset.dateDay;
    if (day && active) pick(isoDay(dayAt(active.year, active.month, Number(day))), true);
  });
  dayGrid.addEventListener("keydown", event => {
    if (!event.target.matches("[data-date-day]") || !active) return;
    const shifts = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 };
    if (!(event.key in shifts) && !["PageUp", "PageDown"].includes(event.key)) return;
    event.preventDefault();
    const date = event.key in shifts
      ? dayAt(active.year, active.month, Number(event.target.dataset.dateDay) + shifts[event.key])
      : dayAt(active.year, active.month + (event.key === "PageUp" ? -1 : 1));
    display(date, true);
  });
  el("[data-date-today]").addEventListener("click", () => active && pick(active.today));
  clear.addEventListener("click", () => active && commit(""));
  apply.addEventListener("click", confirmTime);
  panel.addEventListener("keydown", event => {
    if (event.key !== "Enter" || event.target.tagName !== "INPUT") return;
    event.preventDefault();
    if (event.target === yearInput) switchMonth();
    else confirmTime();
  });
  document.addEventListener("keydown", event => {
    if (event.key !== "Escape" || !open()) return;
    const { button } = active;
    event.preventDefault();
    event.stopPropagation();
    panel.hidePopover();
    button.focus({ preventScroll: true });
  }, true);
  document.addEventListener("scroll", event => {
    if (open() && !panel.contains(event.target)) place();
  }, true);
  window.addEventListener("resize", place);
  window.visualViewport?.addEventListener("resize", place);
  window.visualViewport?.addEventListener("scroll", place);

  function enhance(input) {
    if (input.parentElement?.classList.contains("date-control")) return;
    const wrapper = document.createElement("div");
    wrapper.className = "date-control";
    const button = document.createElement("button");
    button.type = "button";
    button.className = "date-trigger";
    button.innerHTML = calendarIcon;
    const caption = input.type === "date" ? "选择日期" : "选择日期和时间";
    const label = fieldLabel(input);
    button.setAttribute("aria-label", label ? caption + "：" + label : caption);
    button.setAttribute("aria-haspopup", "dialog");
    button.setAttribute("aria-expanded", "false");
    button.title = caption;
    button.addEventListener("click", () => show(input, button));
    input.before(wrapper);
    wrapper.append(input, button);
  }
  const observe = new MutationObserver(records => {
    for (const { addedNodes } of records) for (const node of addedNodes) {
      if (!(node instanceof Element) || !node.isConnected || node === panel || panel.contains(node)) continue;
      if (node.matches(fieldSelector)) enhance(node);
      else node.querySelectorAll(fieldSelector).forEach(enhance);
    }
    if (active && !active.input.isConnected) {
      if (open()) panel.hidePopover();
      else active = null;
    }
  });
  for (const root of document.querySelectorAll("#root, #dialog-root")) {
    root.querySelectorAll(fieldSelector).forEach(enhance);
    observe.observe(root, { childList: true, subtree: true });
  }
}
