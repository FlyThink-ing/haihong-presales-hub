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
  return input.labels[0]?.textContent.trim() || input.closest(".field")?.querySelector("label")?.textContent.trim() || "";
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
