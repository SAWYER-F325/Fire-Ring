// Client half: no UI of its own, plus one row in Settings → General.
//
// 1. It acts on the notch island's "open this conversation" requests.
// 2. It owns the switch that shows or hides the notch indicator.
window.__ModuleLoader__.load({
  id: '@local/dsh-sessions',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const ENDPOINT = 'http://127.0.0.1:47821';
    // Fire Ring 安装插件时把这里换成本机的令牌；后台只认带对令牌的请求。
    const TOKEN = '__FIRE_RING_TOKEN__';
    const FETCH_TIMEOUT_MS = 4000;
    const call = (path, options = {}, timeoutMs = FETCH_TIMEOUT_MS) => {
      const useController = !options.signal && typeof AbortController === 'function';
      const controller = useController ? new AbortController() : null;
      const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
      return fetch(ENDPOINT + path, {
        cache: 'no-store',
        ...options,
        headers: { ...(options.headers || {}), 'X-Bridge-Token': TOKEN },
        ...(controller ? { signal: controller.signal } : {}),
      }).finally(() => { if (timer) clearTimeout(timer); });
    };

    const log = (message) => {
      try {
        call('/log?m=' + encodeURIComponent('[plugin] ' + message)).catch(() => {});
      } catch {}
    };

    function IslandRow() {
      const say = (mac, windows) => (navigator.userAgent.includes('Windows') ? windows : mac);
      const [on, setOn] = React.useState(true);
      const [failed, setFailed] = React.useState(false);

      React.useEffect(() => {
        let alive = true;
        call('/state', { cache: 'no-store' })
          .then((r) => (r.ok ? r.json() : null))
          .then((d) => { if (alive && d) setOn(d.islandEnabled !== false); })
          .catch(() => { if (alive) setFailed(true); });
        return () => { alive = false; };
      }, []);

      const toggle = async () => {
        const next = !on;
        setOn(next);
        try {
          const r = await call('/island?enabled=' + (next ? '1' : '0'), { method: 'POST' });
          if (!r.ok) throw new Error(String(r.status));
        } catch {
          setOn(!next);
          setFailed(true);
        }
      };

      return h('div', {
        style: {
          display: 'flex', alignItems: 'center', justifyContent: 'space-between',
          gap: '16px', padding: '12px 0',
        },
      }, [
        h('div', { key: 'text' }, [
          h('div', { key: 'title', style: { fontSize: '14px' } }, say('刘海提示', '顶部卡片')),
          h('div', { key: 'desc', style: { fontSize: '12px', opacity: .6, marginTop: '2px', lineHeight: '18px' } },
            failed
              ? '连接后台失败：Fire Ring 可能没在运行。'
              : say('在屏幕顶部刘海两侧显示「完成 / 在跑」；关掉后不再占用刘海。', '任务完成或在等你时，屏幕顶部滑下来一张卡片；关掉后不再弹，鼠标移到顶部也不展开。')),
        ]),
        h('button', {
          key: 'switch',
          type: 'button',
          onClick: toggle,
          'aria-pressed': on,
          style: {
            flex: '0 0 auto', minWidth: '64px', padding: '5px 12px', borderRadius: '999px',
            border: '1px solid ' + (on ? 'transparent' : 'rgba(127,127,127,.35)'),
            background: on ? '#8b7cff' : 'transparent',
            color: on ? '#ffffff' : 'inherit',
            font: 'inherit', fontSize: '12px', cursor: 'pointer',
            transition: 'background .18s ease, color .18s ease',
          },
        }, on ? '已开启' : '已关闭'),
      ]);
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        let busy = false;
        let workspaceMissingLogged = false;

        const workspace = () => {
          try { return ctx.get('uiWorkspace'); } catch { return undefined; }
        };

        const first = workspace();
        log('applied; uiWorkspace=' + (first ? 'yes' : 'no') +
            '; openSession=' + (first && typeof first.openSession === 'function' ? 'yes' : 'no'));

        const open = (sessionId) => {
          const target = workspace();
          if (!target) {
            if (!workspaceMissingLogged) { workspaceMissingLogged = true; log('uiWorkspace missing'); }
            return false;
          }
          if (typeof target.openSession !== 'function') return false;
          const candidates = sessionId.startsWith('session-') ? [sessionId] : ['session-' + sessionId, sessionId];
          for (const candidate of candidates) {
            try {
              target.openSession(candidate);
              log('openSession ok for ' + candidate);
              return true;
            } catch {}
          }
          log('openSession failed for ' + sessionId);
          return false;
        };

        // uiSession.sessionStatus is a Map: sessionId -> { running, pendingInteraction, completionUnread }.
        // 这是 DeepSeek Harness 界面上的实时状态，比它写到硬盘的缓存早一两秒。
        // 0.3 起它是单独的服务，直接从 uiSession 上读会报错；更早的版本只有 uiSession。
        const statusStore = () => {
          try {
            return ctx.get('uiSession.sessionStatus') || ctx.get('uiSession')?.sessionStatus || null;
          } catch {
            return null;
          }
        };

        const readStatus = () => {
          const running = [];
          const pending = [];
          try {
            const store = statusStore();
            const snapshot = store && typeof store.getSnapshot === 'function' ? store.getSnapshot() : null;
            if (!snapshot || typeof snapshot.forEach !== 'function') return null;
            snapshot.forEach((status, sessionId) => {
              const id = String(sessionId).replace(/^session-/, '');
              if (status && status.running) running.push(id);
              if (status && status.pendingInteraction) pending.push(id);
            });
          } catch {
            return null;
          }
          return { running: running.sort(), pending: pending.sort() };
        };

        // 状态服务可能比插件晚就绪，没订上就下次再试。订上了就不再动：每次取到的都是
        // 新包的一层，比不出是不是同一个；服务真换了，也还有定时那次来读。
        let subscribed = false;
        let unsubscribeStore = null;
        const ensureSubscribed = () => {
          if (subscribed) return;
          const store = statusStore();
          if (!store || typeof store.subscribe !== 'function') return;
          try {
            const off = store.subscribe(() => { report(); });
            subscribed = true;
            if (typeof off === 'function') unsubscribeStore = off;
          } catch {}
        };

        // 一有变化就告诉 Fire Ring；没变化时每 5 秒说一声「插件还在」。
        let lastKey = '';
        let lastSent = 0;
        let lastAttemptKey = '';
        let lastAttempt = 0;
        let lastPending = new Set();
        let sending = false;
        let connectedLogged = false;
        const report = async (force = false) => {
          ensureSubscribed();
          if (sending) return;
          const status = readStatus();
          if (!status) return;
          const key = JSON.stringify(status);
          const now = Date.now();
          if (!force && key === lastKey && now - lastSent < 5000) return;
          if (!force && key === lastAttemptKey && now - lastAttempt < 2000) return;
          lastAttemptKey = key;
          lastAttempt = now;
          sending = true;
          try {
            const response = await call('/dsh-live', { method: 'POST', body: JSON.stringify({ v: 2, ...status }) });
            if (!response.ok) return;
            if (!connectedLogged) { connectedLogged = true; log('live status connected'); }
            lastKey = key;
            lastSent = Date.now();
            const pending = new Set(status.pending);
            for (const id of pending) if (!lastPending.has(id)) log('waiting for input: ' + id.slice(0, 8));
            for (const id of lastPending) if (!pending.has(id)) log('input received: ' + id.slice(0, 8));
            lastPending = pending;
          } catch {
          } finally {
            sending = false;
          }
        };

        ensureSubscribed();
        const fast = setInterval(() => { report(false); }, 250);
        const onWake = () => { report(true); };
        if (typeof window !== 'undefined') window.addEventListener('focus', onWake);
        if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onWake);
        ctx.effect(() => () => {
          clearInterval(fast);
          try { unsubscribeStore?.(); } catch {}
          unsubscribeStore = null;
          if (typeof window !== 'undefined') window.removeEventListener('focus', onWake);
          if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onWake);
        });

        const poll = async () => {
          if (busy) return;
          busy = true;
          try {
            const response = await call('/state', { cache: 'no-store' });
            if (!response.ok) return;
            const data = await response.json();
            if (!data || !data.pendingOpen) return;
            if (open(data.pendingOpen)) {
              await call('/opened', { method: 'GET', cache: 'no-store' }).catch(() => {});
            }
          } catch {
          } finally {
            busy = false;
          }
        };

        const timer = setInterval(poll, 1000);
        poll();
        ctx.effect(() => () => clearInterval(timer));

        ctx.slots.inject('settings.general.item', () =>
          ctx.slots.register(
            { name: 'settings.general.item', id: 'dsh-island-toggle', order: 24 },
            IslandRow,
          ),
        );
      },
    };
  },
});
