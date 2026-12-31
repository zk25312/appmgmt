/* 应用管理前端：图标网格、单击选择/取消、框选多选、分类归属 */
(function () {
  "use strict";
  var UNCATEGORIZED = "__uncategorized__";
  var PROTECTED = "__protected__";
  var state = {
    apps: [], categories: [], uncategorizedName: "首页",
    activeTab: UNCATEGORIZED, selected: {}, isAdmin: true,
    drag: null, loading: false, lastLoad: 0
  };
  var $ = function (id) { return document.getElementById(id); };

  function esc(s) {
    return String(s === null || s === undefined ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  function showMsg(text, type) {
    $("msg-area").innerHTML = '<div class="msg ' + (type || "info") + '">' + esc(text) + "</div>";
    setTimeout(function () { $("msg-area").innerHTML = ""; }, 8000);
  }

  function api(url, opts) {
    return fetch(url, opts || {}).then(function (r) {
      return r.text().then(function (t) {
        try { return JSON.parse(t); } catch (e) { throw new Error("HTTP " + r.status + " 响应异常"); }
      });
    });
  }

  function post(url, body) {
    return api(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    });
  }

  function tabApps(tab) {
    return state.apps.filter(function (a) { return a.categoryId === tab; });
  }

  function isProtectedTab() { return state.activeTab === PROTECTED; }

  function dependencyLocked(a) {
    return !!(a && a.protected && (a.dependents || []).length > 0);
  }

  function isSelectable(a) {
    return !!a && !dependencyLocked(a);
  }

  function load() {
    state.loading = true;
    state.lastLoad = Date.now();
    return api("api/apps").then(function (d) {
      state.apps = d.apps || [];
      state.categories = d.categories || [];
      state.uncategorizedName = d.uncategorizedName || "首页";
      state.isAdmin = d.isAdmin !== false;
      if (!tabExists(state.activeTab)) state.activeTab = UNCATEGORIZED;
      // 清理已不在当前页的选中项
      var valid = {};
      tabApps(state.activeTab).forEach(function (a) {
        if (isSelectable(a) && state.selected[a.name]) valid[a.name] = true;
      });
      state.selected = valid;
      renderTabs();
      renderGrid();
      if (!state.isAdmin) showMsg("当前不是管理员，仅可查看", "err");
    }).catch(function (e) {
      showMsg("加载失败：" + e.message, "err");
    }).then(function () {
      state.loading = false;
    });
  }

  function maybeRefresh() {
    if (state.loading || state.busy || state.drag) return;
    if (Date.now() - state.lastLoad < 1500) return;
    var dlg = $("dlg");
    if (dlg && !dlg.classList.contains("hidden")) return;
    load();
  }

  function tabExists(id) {
    return id === UNCATEGORIZED || id === PROTECTED ||
      state.categories.some(function (c) { return c.id === id; });
  }

  function renderTabs() {
    var unc = tabApps(UNCATEGORIZED).length;
    var prot = tabApps(PROTECTED).length;
    var html = '<div class="tab' + (state.activeTab === UNCATEGORIZED ? " active" : "") +
      '" data-tab="' + UNCATEGORIZED + '">' + esc(state.uncategorizedName) +
      ' <span class="cnt">' + unc + "</span></div>";
    state.categories.forEach(function (c) {
      html += '<div class="tab' + (state.activeTab === c.id ? " active" : "") +
        '" data-tab="' + esc(c.id) + '">' + esc(c.name) +
        ' <span class="cnt">' + tabApps(c.id).length + "</span></div>";
    });
    html += '<div class="tab" data-tab="__new__">+ 新建分类</div>';
    html += '<div class="tab prot-tab' + (state.activeTab === PROTECTED ? " active" : "") +
      '" data-tab="' + PROTECTED + '">受保护（依赖） <span class="cnt">' + prot + "</span></div>";
    $("tabs").innerHTML = html;
  }

  function renderGrid() {
    var apps = tabApps(state.activeTab);
    var prot = isProtectedTab();
    $("page-title").textContent = prot ? "受保护（依赖应用）" :
      (state.activeTab === UNCATEGORIZED ? state.uncategorizedName :
        (state.categories.filter(function (c) { return c.id === state.activeTab; })[0] || {}).name || "分类");
    $("page-hint").textContent = prot
      ? "受保护的依赖：被其他应用依赖的点击查看依赖它的应用且不可卸载；无依赖的可选中后卸载"
      : "单击图标选中，再点一次取消；拖动框选多个；点空白处清空已选";
    $("btn-rename").classList.toggle("hidden", prot);
    $("btn-del-cat").classList.toggle("hidden", prot || state.activeTab === UNCATEGORIZED);
    $("btn-assign").classList.toggle("hidden", prot);
    $("btn-select-all").disabled = !apps.filter(isSelectable).length;
    $("btn-assign").disabled = prot || selCount() === 0;

    var html = '<div id="select-box"></div>';
    apps.forEach(function (a) {
      var locked = dependencyLocked(a);
      var sel = !locked && state.selected[a.name];
      var statusText = a.status === "running" ? "运行中" :
        a.status === "stopped" ? "已停止" :
        a.status === "nostart" ? "无启动项" : "未知";
      var dot = locked ? '<span class="lock" title="仍被其他应用依赖">🔒</span>' :
        '<span class="dot ' + (a.status === "running" ? "running" : a.status === "stopped" ? "stopped" : "") +
        '" title="状态：' + statusText + '"></span>';
      var depLabel = "";
      if (locked) {
        depLabel = '<div class="dep-label lock-label">被 ' + (a.dependents || []).length + " 个应用依赖</div>";
      } else if (a.uninstallWizard) {
        depLabel = '<div class="dep-label lock-label">' +
          (a.protected ? "无依赖，需应用中心卸载" : "卸载需应用中心") + "</div>";
      } else if (a.protected) {
        depLabel = '<div class="dep-label free-label">无应用依赖，可卸载</div>';
      }
      html += '<div class="tile' + (sel ? " selected" : "") + (locked ? " protected" : "") +
        (a.protected && !locked ? " depfree" : "") +
        '" data-app="' + esc(a.name) + '">' + dot +
        '<img src="api/icon?app=' + encodeURIComponent(a.name) + '" alt="" draggable="false" ' +
        'onerror="this.style.display=\'none\';this.nextElementSibling.style.display=\'flex\'">' +
        '<div class="fallback" style="display:none">' + esc((a.displayName || a.name).slice(0, 1)) + "</div>" +
        '<div class="name" title="' + esc(a.displayName) + '">' + esc(a.displayName) + "</div>" +
        '<div class="id">' + esc(a.name) + "</div>" + depLabel + "</div>";
    });
    if (!apps.length) html += '<div class="hint" style="padding:20px;">该页暂无图标</div>';
    $("grid").innerHTML = html;
    updateSelCount();
  }

  function selCount() {
    return Object.keys(state.selected).filter(function (k) { return state.selected[k]; }).length;
  }

  function updateSelCount() {
    var n = selCount();
    var blockedUninstall = selectedNames().some(function (name) {
      var a = appByName(name);
      return a && (a.dependents || []).length > 0;
    });
    $("sel-count").textContent = "已选 " + n + " 个";
    $("btn-stop-sel").disabled = n === 0 || !state.isAdmin || isProtectedTab();
    $("btn-start-sel").disabled = n === 0 || !state.isAdmin || isProtectedTab();
    $("btn-uninstall-sel").disabled = n === 0 || !state.isAdmin || blockedUninstall;
    $("btn-open-sel").disabled = n === 0 || !state.isAdmin || isProtectedTab();
    $("btn-assign").disabled = n === 0 || isProtectedTab() || !state.isAdmin;
  }

  function selectedNames() {
    return Object.keys(state.selected).filter(function (k) { return state.selected[k]; });
  }

  function pageNames() {
    return tabApps(state.activeTab).filter(isSelectable)
      .map(function (a) { return a.name; });
  }

  /* ---------- 选择 / 框选 ---------- */
  function gridRect() { return $("grid").getBoundingClientRect(); }

  function overlayBox(box) {
    var r = gridRect();
    var el = $("select-box");
    if (!el) return;
    el.style.display = "block";
    el.style.left = (box.x1 - r.left) + "px";
    el.style.top = (box.y1 - r.top) + "px";
    el.style.width = (box.x2 - box.x1) + "px";
    el.style.height = (box.y2 - box.y1) + "px";
  }

  $("grid").addEventListener("pointerdown", function (ev) {
    if (ev.button !== 0) return;
    var tile = ev.target.closest ? ev.target.closest(".tile") : null;
    state.drag = {
      x: ev.clientX, y: ev.clientY, moved: false,
      startTile: tile ? tile.getAttribute("data-app") : null,
      pointerId: ev.pointerId
    };
  });

  window.addEventListener("pointermove", function (ev) {
    var d = state.drag;
    if (!d || d.pointerId !== ev.pointerId) return;
    if (!d.moved && Math.hypot(ev.clientX - d.x, ev.clientY - d.y) > 5) d.moved = true;
    if (d.moved) {
      overlayBox({
        x1: Math.min(d.x, ev.clientX), y1: Math.min(d.y, ev.clientY),
        x2: Math.max(d.x, ev.clientX), y2: Math.max(d.y, ev.clientY)
      });
    }
  });

  window.addEventListener("pointerup", function (ev) {
    var d = state.drag;
    if (!d || d.pointerId !== ev.pointerId) return;
    state.drag = null;
    var boxEl = $("select-box");
    if (boxEl) boxEl.style.display = "none";
    if (!d.moved) {
      // 单击选中，再点取消
      if (d.startTile) {
        var app = appByName(d.startTile);
        if (app && dependencyLocked(app)) {
          // 被其他应用依赖的受保护应用：点击查看依赖它的应用，不可选择/卸载
          showDependents(app);
        } else if (isSelectable(app)) {
          if (state.selected[d.startTile]) delete state.selected[d.startTile];
          else state.selected[d.startTile] = true;
        }
      } else {
        // 点空白清空所有已选
        state.selected = {};
      }
    } else {
      // 框选：与选框相交的可操作图标都加入选择
      var bx1 = Math.min(d.x, ev.clientX), bx2 = Math.max(d.x, ev.clientX);
      var by1 = Math.min(d.y, ev.clientY), by2 = Math.max(d.y, ev.clientY);
      $("grid").querySelectorAll(".tile:not(.protected)").forEach(function (tile) {
        var r = tile.getBoundingClientRect();
        if (r.left < bx2 && r.right > bx1 && r.top < by2 && r.bottom > by1) {
          state.selected[tile.getAttribute("data-app")] = true;
        }
      });
    }
    renderGrid();
  });

  /* ---------- 操作 ---------- */
  function showResultError(text) {
    $("result-card").classList.remove("hidden");
    $("result-area").innerHTML = '<div class="msg err">' + esc(text) + "</div>";
  }

  function renderResults(verb, rs) {
    var ok = rs.filter(function (r) { return r.ok; }).length;
    $("result-card").classList.remove("hidden");
    $("result-area").innerHTML = '<div class="msg ' + (ok === rs.length ? "ok" : "info") + '">' +
      verb + "完成：成功 " + ok + " / " + rs.length + "</div>" +
      rs.map(function (r) {
        return '<div style="padding:6px 0;border-bottom:1px solid #f3f4f6;font-size:13px;">' +
          '<b>' + esc(r.app) + '</b> <span class="tag ' + (r.ok ? "run" : "stop") + '">' +
          (r.ok ? "成功" : "失败") + "</span>" +
          (r.ok ? "" : '<pre>' + esc(r.output || "") + "</pre>") + "</div>";
      }).join("");
  }

  function resolveOpenUrl(app) {
    var o = app.open;
    if (!o || !o.url) return "";
    if (o.absolute || o.gateway) return o.url;
    if (o.port) {
      var proto = o.protocol || (window.location.protocol === "https:" ? "https" : "http");
      return proto + "://" + window.location.hostname + ":" + o.port + (o.url || "/");
    }
    return o.url;
  }

  function appByName(name) {
    return state.apps.filter(function (a) { return a.name === name; })[0];
  }

  function multiUrl(names) {
    var u = new URL("multi", document.baseURI);
    u.searchParams.set("apps", names.join(","));
    return u.href;
  }

  function openOne(name) {
    var app = appByName(name);
    var rs = [];
    if (!app) { rs.push({app: name, ok: false, output: "应用不存在"}); renderResults("打开", rs); return; }
    if (app.status === "nostart") { rs.push({app: name, ok: false, output: "该应用没有启动项"}); renderResults("打开", rs); return; }
    var url = resolveOpenUrl(app);
    if (!url) { rs.push({app: name, ok: false, output: "该应用没有可打开的界面"}); renderResults("打开", rs); return; }
    if (app.status !== "stopped") {
      var win = window.open(url, "_blank");
      if (!win) rs.push({app: name, ok: false, output: "浏览器拦截了新标签页，请允许弹出窗口"});
      else rs.push({app: name, ok: true, output: url});
      renderResults("打开", rs);
      return;
    }
    // 先占住新标签页，启用完成后再导航，避免异步打开被浏览器拦截。
    var blank = window.open("about:blank", "_blank");
    if (!blank) { rs.push({app: name, ok: false, output: "浏览器拦截了新标签页，请允许弹出窗口"}); renderResults("打开", rs); return; }
    $("result-card").classList.remove("hidden");
    $("result-area").innerHTML = '<div class="hint">正在自动启用并打开…</div>';
    post("api/batch", { action: "start", apps: [name] }).then(function (d) {
      if (d.error) throw new Error(d.error);
      var r = (d.results || [])[0] || {ok: false, output: "未知错误"};
      if (!r.ok) throw new Error(r.output || "启用失败");
      if (!blank.closed) blank.location.href = url;
      rs.push({app: name, ok: true, output: url});
    }).catch(function (e) {
      try { if (blank && !blank.closed) blank.close(); } catch (err) {}
      rs.push({app: name, ok: false, output: "启用失败：" + e.message});
    }).then(function () {
      renderResults("打开", rs);
      updateSelCount();
      load();
    });
  }

  function openMany(names) {
    var rs = [];
    var ready = [];
    var pending = [];
    names.forEach(function (name) {
      var app = appByName(name);
      if (!app) { rs.push({app: name, ok: false, output: "应用不存在"}); return; }
      if (app.status === "nostart") { rs.push({app: name, ok: false, output: "该应用没有启动项"}); return; }
      var url = resolveOpenUrl(app);
      if (!url) { rs.push({app: name, ok: false, output: "该应用没有可打开的界面"}); return; }
      if (app.status === "stopped") pending.push({name: name, url: url});
      else ready.push({name: name, url: url});
    });
    if (!ready.length && !pending.length) { renderResults("打开", rs); return; }

    // 只占用一个兜底窗口：浏览器拦截多弹窗时，选中的多个应用都放进这一个窗口里用标签页打开。
    var fallback = window.open("about:blank", "_blank");
    if (!fallback) {
      ready.concat(pending).forEach(function (item) {
        rs.push({app: item.name, ok: false, output: "浏览器拦截了新标签页，请允许弹出窗口"});
      });
      renderResults("打开", rs);
      return;
    }

    var blocked = [];
    function openTab(item) {
      var w = window.open(item.url, "_blank");
      if (w) rs.push({app: item.name, ok: true, output: item.url});
      else blocked.push(item);
    }
    ready.forEach(openTab);

    function finish() {
      if (blocked.length === 1) {
        if (fallback && !fallback.closed) {
          fallback.location.href = blocked[0].url;
          rs.push({app: blocked[0].name, ok: true, output: blocked[0].url});
        } else {
          rs.push({app: blocked[0].name, ok: false, output: "浏览器拦截了新标签页，请允许弹出窗口"});
        }
      } else if (blocked.length > 1) {
        if (fallback && !fallback.closed) {
          fallback.location.href = multiUrl(blocked.map(function (x) { return x.name; }));
          blocked.forEach(function (item) {
            rs.push({app: item.name, ok: true, output: "已在新窗口标签页中打开"});
          });
        } else {
          blocked.forEach(function (item) {
            rs.push({app: item.name, ok: false, output: "浏览器拦截了新标签页，请允许弹出窗口"});
          });
        }
      } else if (fallback && !fallback.closed) {
        fallback.close();
      }
      renderResults("打开", rs);
      updateSelCount();
      if (pending.length) load();
    }

    if (pending.length) {
      $("result-card").classList.remove("hidden");
      $("result-area").innerHTML = '<div class="hint">正在自动启用并打开 ' + pending.length + " 个应用…</div>";
      post("api/batch", { action: "start", apps: pending.map(function (x) { return x.name; }) }).then(function (d) {
        if (d.error) throw new Error(d.error);
        var resultMap = {};
        (d.results || []).forEach(function (r) { resultMap[r.app] = r; });
        pending.forEach(function (item) {
          var r = resultMap[item.name];
          if (!r || !r.ok) {
            rs.push({app: item.name, ok: false, output: r ? (r.output || "启用失败") : "启用失败"});
            return;
          }
          openTab(item);
        });
        finish();
      }).catch(function (e) {
        pending.forEach(function (item) {
          rs.push({app: item.name, ok: false, output: "启用失败：" + e.message});
        });
        finish();
      });
    } else {
      finish();
    }
  }

  function openSelected() {
    var names = selectedNames();
    if (!names.length) { showResultError("请先选择应用"); return; }
    if (!state.isAdmin) { showResultError("仅管理员可操作"); return; }
    if (names.length === 1) openOne(names[0]);
    else openMany(names);
  }

  function batch(action, names) {
    if (!names.length) { showResultError("请先选择应用"); return; }
    if (!state.isAdmin) { showResultError("仅管理员可操作"); return; }
    if (action === "uninstall") {
      var tip = "确定卸载以下 " + names.length + " 个应用？此操作不可逆：\n" + names.join("、");
      if (!window.confirm(tip)) return;
    }
    var verb = action === "start" ? "启用" : action === "stop" ? "停用" : "卸载";
    $("result-card").classList.remove("hidden");
    $("result-area").innerHTML = '<div class="hint">正在执行 ' + verb +
      " " + names.length + " 个应用…</div>";
    $("btn-stop-sel").disabled = true;
    $("btn-start-sel").disabled = true;
    $("btn-uninstall-sel").disabled = true;
    $("btn-open-sel").disabled = true;
    post("api/batch", { action: action, apps: names }).then(function (d) {
      if (d.error) {
        $("result-area").innerHTML = '<div class="msg err">' + esc(d.error) + "</div>";
        updateSelCount();
        return;
      }
      var rs = d.results || [];
      renderResults(verb, rs);
      load();
    }).catch(function (e) {
      $("result-area").innerHTML = '<div class="msg err">执行失败：' + esc(e.message) + "</div>";
      updateSelCount();
    });
  }

  /* ---------- 弹窗：新建 / 重命名 / 分配 ---------- */
  function showDependents(app) {
    state.dlgKind = "dependents";
    $("dlg-title").textContent = "依赖「" + (app.displayName || app.name) + "」的应用";
    $("dlg-input").classList.add("hidden");
    $("dlg-list").classList.remove("hidden");
    var deps = app.dependents || [];
    var html = '<div class="hint" style="margin-bottom:8px;">以下应用依赖它；直接卸载会导致这些应用无法运行：</div>';
    deps.forEach(function (name) {
      var a = appByName(name);
      html += '<div class="dep-item"><b>' + esc(a ? (a.displayName || a.name) : name) + "</b>" +
        '<div class="id">' + esc(name) + "</div></div>";
    });
    $("dlg-list").innerHTML = html;
    $("dlg-ok").textContent = "知道了";
    $("dlg").classList.remove("hidden");
  }

  function openDialog(title, kind, value) {
    $("dlg-title").textContent = title;
    $("dlg-input").value = value || "";
    $("dlg-input").classList.toggle("hidden", kind === "assign");
    $("dlg-list").classList.toggle("hidden", kind !== "assign");
    if (kind === "assign") {
      var html = '<div class="hint" style="margin-bottom:8px;">选择目标分类（移过去后将从原页/首页中移除）：</div>' +
        '<div class="tab" data-assign="" style="margin-bottom:6px;width:100%;">↩ 移回首页</div>';
      state.categories.forEach(function (c) {
        html += '<div class="tab" data-assign="' + esc(c.id) + '" style="margin-bottom:6px;width:100%;">' +
          esc(c.name) + "</div>";
      });
      html += '<div class="hint" style="margin:10px 0 6px;">或新建分类并移入：</div>' +
        '<input type="text" id="assign-new-name" maxlength="40" placeholder="新分类名称">';
      $("dlg-list").innerHTML = html;
      $("dlg-ok").textContent = "新建并移入";
    } else {
      $("dlg-ok").textContent = "确定";
    }
    $("dlg").classList.remove("hidden");
    state.dlgKind = kind;
  }

  function closeDialog() { $("dlg").classList.add("hidden"); state.dlgKind = null; }

  $("dlg-list").addEventListener("click", function (ev) {
    var t = ev.target.closest ? ev.target.closest("[data-assign]") : null;
    if (!t) return;
    assignTo(t.getAttribute("data-assign"));
  });

  function assignTo(categoryId) {
    var names = selectedNames();
    post("api/categories", { op: "assign", apps: names, categoryId: categoryId }).then(function (d) {
      if (d.error) { showMsg(d.error, "err"); return; }
      closeDialog();
      state.selected = {};
      showMsg("已将 " + (d.moved || []).length + " 个图标移入分类", "ok");
      state.activeTab = categoryId || UNCATEGORIZED;
      load();
    }).catch(function (e) { showMsg("分配失败：" + e.message, "err"); });
  }

  $("dlg-ok").onclick = function () {
    var kind = state.dlgKind;
    if (kind === "dependents") { closeDialog(); return; }
    var name = ($("dlg-input").value || "").trim();
    if (kind === "assign") {
      var newName = ($("assign-new-name").value || "").trim();
      if (!newName) { showMsg("请输入新分类名称", "err"); return; }
      // 先建分类再分配
      var cats = state.categories.concat([{ id: "c" + Date.now(), name: newName, apps: [] }]);
      post("api/categories", { op: "save", categories: cats }).then(function (d) {
        if (d.error) { showMsg(d.error, "err"); return; }
        var created = (d.categories || []).filter(function (c) { return c.name === newName; })[0];
        if (created) assignTo(created.id);
      }).catch(function (e) { showMsg("新建分类失败：" + e.message, "err"); });
      return;
    }
    if (!name) { showMsg("请输入名称", "err"); return; }
    if (kind === "new") {
      var list = state.categories.concat([{ id: "c" + Date.now(), name: name, apps: [] }]);
      post("api/categories", { op: "save", categories: list }).then(function (d) {
        if (d.error) { showMsg(d.error, "err"); return; }
        state.categories = d.categories || [];
        state.activeTab = state.categories[state.categories.length - 1].id;
        closeDialog(); showMsg("分类已创建", "ok"); load();
      }).catch(function (e) { showMsg("保存失败：" + e.message, "err"); });
    } else if (kind === "rename") {
      if (state.activeTab === UNCATEGORIZED) {
        post("api/categories", { op: "renameUncategorized", name: name }).then(function (d) {
          if (d.error) { showMsg(d.error, "err"); return; }
          closeDialog(); showMsg("已重命名", "ok"); load();
        });
      } else {
        state.categories.forEach(function (c) {
          if (c.id === state.activeTab) c.name = name;
        });
        post("api/categories", { op: "save", categories: state.categories }).then(function () {
          closeDialog(); showMsg("已重命名", "ok"); load();
        });
      }
    }
  };
  $("dlg-cancel").onclick = closeDialog;

  $("tabs").addEventListener("click", function (ev) {
    var t = ev.target.closest ? ev.target.closest("[data-tab]") : null;
    if (!t) return;
    var id = t.getAttribute("data-tab");
    if (id === "__new__") { openDialog("新建分类", "new", ""); return; }
    state.activeTab = id;
    state.selected = {};
    renderTabs();
    renderGrid();
  });

  $("btn-select-all").onclick = function () {
    pageNames().forEach(function (n) { state.selected[n] = true; });
    renderGrid();
  };
  $("btn-clear-sel").onclick = function () { state.selected = {}; renderGrid(); };
  $("btn-stop-sel").onclick = function () { batch("stop", selectedNames()); };
  $("btn-start-sel").onclick = function () { batch("start", selectedNames()); };
  $("btn-uninstall-sel").onclick = function () { batch("uninstall", selectedNames()); };
  $("btn-open-sel").onclick = openSelected;
  $("btn-assign").onclick = function () {
    if (selCount() === 0) { showMsg("请先选择图标", "err"); return; }
    openDialog("分配到分类", "assign", "");
  };
  $("btn-rename").onclick = function () {
    var cur = state.activeTab === UNCATEGORIZED ? state.uncategorizedName :
      (state.categories.filter(function (c) { return c.id === state.activeTab; })[0] || {}).name || "";
    openDialog("重命名当前页", "rename", cur);
  };
  $("btn-del-cat").onclick = function () {
    if (isProtectedTab() || state.activeTab === UNCATEGORIZED) return;
    var c = state.categories.filter(function (x) { return x.id === state.activeTab; })[0];
    if (!c || !window.confirm("删除分类「" + c.name + "」？其中的图标将回到「" + state.uncategorizedName + "」，不会停用应用。")) return;
    state.categories = state.categories.filter(function (x) { return x.id !== state.activeTab; });
    state.activeTab = UNCATEGORIZED;
    state.selected = {};
    post("api/categories", { op: "save", categories: state.categories }).then(function () {
      showMsg("分类已删除", "ok"); load();
    }).catch(function (e) { showMsg("删除失败：" + e.message, "err"); });
  };

  window.addEventListener("focus", maybeRefresh);
  document.addEventListener("visibilitychange", function () {
    if (!document.hidden) maybeRefresh();
  });

  load();
})();
