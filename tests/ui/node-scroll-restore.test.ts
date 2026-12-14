/**
 * P0-C3：节点页滚动位置恢复单元测试。
 *
 * 在 vm 沙箱里执行 public/index.html 的真实 renderNodes / detachNodePage / attachNodePage /
 * renderNodeWindow / scrollNodesToTop 等函数，用可读写的 scrollTop / scrollHeight 桩验证：
 * - 离开前可见时保存 scrollTop，返回后恢复并夹紧；
 * - 搜索 / 状态筛选 / 协议筛选归零，排序保留；
 * - 结果集变短时恢复值夹紧到合法范围；
 * - virtual 先建 spacer 再写 scrollTop，full 在完整 DOM 后写；
 * - 连续往返无累积偏移。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { describe, it, expect, beforeEach } from 'vitest';

const source = readFileSync(resolve(process.cwd(), 'public/index.html'), 'utf8');

function extractFunction(name: string): string {
  let m = new RegExp(`^function ${name}\\(`, 'm').exec(source);
  if (!m) m = new RegExp(`^async function ${name}\\(`, 'm').exec(source);
  if (!m) throw new Error(`function ${name} not found`);
  const brace = source.indexOf('{', m.index);
  let depth = 0;
  for (let i = brace; i < source.length; i++) {
    if (source[i] === '{') depth++;
    else if (source[i] === '}') {
      depth--;
      if (depth === 0) return source.slice(m.index, i + 1);
    }
  }
  throw new Error(`function ${name} braces not closed`);
}

function extractBlock(start: string, end: string): string {
  const i = source.indexOf(start);
  const j = source.indexOf(end, i + 1);
  if (i < 0 || j < 0) throw new Error(`block not found: ${start}`);
  return source.slice(i, j);
}

const VIRTUAL_BLOCK = extractBlock(
  '// ===== 节点列表：P0-B1 虚拟滚动 + P0-B2 固定行高 =====',
  '// ===== 输出国家组',
);

type FakeEl = {
  id: string;
  value: string;
  textContent: string;
  innerHTML: string;
  display: string;
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  style: { setProperty: (k: string, v: string) => void };
  classList: { add: () => void; remove: () => void; toggle: () => void; contains: () => boolean };
  dataset: Record<string, string>;
  listeners: Record<string, number>;
  addEventListener: (t: string) => void;
  hidden?: boolean;
};

function fakeEl(id: string, extra: Partial<FakeEl> = {}): FakeEl {
  return {
    id,
    value: '',
    textContent: '',
    innerHTML: '',
    display: '',
    scrollTop: 0,
    scrollHeight: 0,
    clientHeight: 813,
    style: { setProperty: () => {} },
    classList: { add: () => {}, remove: () => {}, toggle: () => {}, contains: () => false },
    dataset: {},
    listeners: {},
    addEventListener: () => {},
    ...extra,
  };
}

const ROW_H = 64;

function makeSandbox(nodes: Array<Record<string, unknown>>, opts: { mode?: 'virtual' | 'full' } = {}) {
  const els = new Map<string, FakeEl>();
  const el = (id: string) => {
    let e = els.get(id);
    if (!e) { e = fakeEl(id); els.set(id, e); }
    return e;
  };
  for (const id of ['nodesScroll', 'nodesTableBody', 'nodesEmpty', 'nodeHealthFilter', 'nodeProtocolFilter', 'nodeSort', 'nodeListCount', 'latencySortMark']) el(id);
  const card = fakeEl('card');
  const sc = el('nodesScroll');
  const tbody = el('nodesTableBody');
  const rafQueue = new Map<number, () => void>();
  const cancelled: number[] = [];
  let rafId = 0;
  const stats = { bindCalls: 0, renders: 0 };

  // 模拟浏览器：spacer/行写入 tbody 后，scrollHeight 随之变化并夹紧 scrollTop
  const spacerHeights = () => [...tbody.innerHTML.matchAll(/class="nd-spacer"[^>]*>[\s\S]*?height:([\d.]+)px/g)].map((m) => +m[1]);
  const rowCount = () => (tbody.innerHTML.match(/class="nd-nm-name"/g) || []).length;
  const syncMetrics = () => {
    const total = spacerHeights().reduce((a, b) => a + b, 0) + rowCount() * ROW_H;
    sc.scrollHeight = +total.toFixed(2);
    const max = Math.max(0, sc.scrollHeight - sc.clientHeight);
    if (sc.scrollTop > max) sc.scrollTop = max;
    if (sc.scrollTop < 0) sc.scrollTop = 0;
  };
  Object.defineProperty(tbody, 'innerHTML', {
    get() { return (tbody as unknown as { _html: string })._html || ''; },
    set(v: string) {
      (tbody as unknown as { _html: string })._html = v;
      syncMetrics();
    },
  });

  const sandbox: Record<string, unknown> = {
    NODE_VISIBLE_ROWS: 12,
    NODE_RENDER_MODE: opts.mode || 'virtual',
    bindNodeScrollbar: () => {
      const rail = el('nodesScrollRail');
      if (rail.dataset.bound === '1') return;
      rail.dataset.bound = '1';
      stats.bindCalls++;
      sc.listeners.scroll = (sc.listeners.scroll || 0) + 1;
    },
    syncNodeScrollMetrics: () => {},
    syncNodeScrollbar: () => {
      const rail = el('nodesScrollRail');
      const thumb = el('nodesScrollThumb');
      const max = sc.scrollHeight - sc.clientHeight;
      if (max <= 1) { rail.hidden = true; return; }
      rail.hidden = false;
      const railH = rail.clientHeight || 764;
      const th = Math.max(28, Math.round(railH * (sc.clientHeight / sc.scrollHeight)));
      const travel = Math.max(0, railH - th);
      thumb.dataset.translateY = String(+(((sc.scrollTop / max) * travel)).toFixed(1));
    },
    applyNodeStats: () => {},
    updateSidebarBadges: () => {},
    applyNodeTipPref: () => {},
    syncSeg: () => {},
    escHtml: (v: unknown) => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'),
    protocolTagClass: () => '',
    displayProtocol: (n: Record<string, unknown>) => String(n.protocol || ''),
    latencyCell: (n: Record<string, unknown>) => `<span>${n.latency ?? '未探测'}</span>`,
    nodeFlagOf: (n: Record<string, unknown>) => ({ flag: '', label: String(n.name || '') }),
    ND_ICON_UP: '', ND_ICON_DOWN: '', ND_ICON_LOCK: '', ND_ICON_UNLOCK: '',
    ND_ICON_LOGOUT: '', ND_ICON_RESTORE: '', ND_ICON_BOLT: '', ND_ICON_COPY: '',
    ND_ICON_HIST: '', ND_ICON_SHIELD: '', ND_ICON_LOCK_SM: '', ND_ICON_LOGOUT_SM: '',
    requestAnimationFrame: (fn: () => void) => { rafId++; rafQueue.set(rafId, fn); return rafId; },
    cancelAnimationFrame: (id: number) => { cancelled.push(id); rafQueue.delete(id); },
    document: {
      getElementById: (id: string) => el(id),
      querySelector: (sel: string) => (sel === '.nd-table-card' ? card : null),
      querySelectorAll: () => [],
    },
    state: {
      nodes,
      nodeHealth: {},
      nodeView: {},
      nodeDirty: false,
      nodeLatencySort: null,
      currentPage: 'nodes',
      nodeSearchCommitted: '',
      nodeViewDetached: false,
      nodeScrollTop: 0,
      nodeStats: { original: nodes.length },
      nodeLastProbe: 0,
    },
  };
  vm.createContext(sandbox);
  vm.runInContext([
    extractFunction('nodeLatency'),
    extractFunction('nodeSortRank'),
    extractFunction('defaultNodeOrder'),
    extractFunction('scrollNodesToTop'),
    VIRTUAL_BLOCK,
    extractFunction('detachNodePage'),
    extractFunction('attachNodePage'),
  ].join('\n'), sandbox);
  vm.runInContext(`NODE_RENDER_MODE = ${JSON.stringify(opts.mode || 'virtual')};`, sandbox);
  return {
    sandbox, el, sc, tbody, card, stats, cancelled, rafQueue,
    render: () => (sandbox.renderNodes as () => void)(),
    attach: () => (sandbox.attachNodePage as () => boolean)(),
    detach: () => (sandbox.detachNodePage as () => void)(),
    top: () => (sandbox.scrollNodesToTop as () => void)(),
    setMode: (m: string) => vm.runInContext(`NODE_RENDER_MODE = ${JSON.stringify(m)};`, sandbox),
    rowCount,
    spacers: spacerHeights,
    firstRow: () => (tbody.innerHTML.match(/class="nd-nm-name"(?:[^>]*)>([^<]*)<\/div>/) || [])[1],
    renderedStart: () => (sandbox.state as { nodeView: { renderedStart: number } }).nodeView.renderedStart,
    state: () => sandbox.state as {
      nodeScrollTop: number; nodeViewDetached: boolean; nodeDirty: boolean;
      nodes: Array<Record<string, unknown>>; nodeSearchCommitted: string;
      nodeView: { items: unknown[]; renderedStart: number; renderedEnd: number };
    },
  };
}

let seq = 0;
beforeEach(() => { seq = 0; });

function mkNode(over: Record<string, unknown> = {}): Record<string, unknown> {
  seq++;
  return {
    fingerprint: `fp-${seq}`,
    name: `NODE-${String(seq).padStart(5, '0')}`,
    server: `10.0.0.${seq}`,
    port: 443,
    protocol: 'vless',
    latency: 100,
    healthStatus: 'alive',
    score: 90,
    dropped: false,
    locked: false,
    excluded: false,
    countryExcluded: false,
    tls: true,
    ...over,
  };
}

describe('P0-C3：离开/返回恢复', () => {
  it('中部 scrollTop=1600 → detach → attach 恢复', () => {
    const h = makeSandbox(Array.from({ length: 5000 }, () => mkNode()));
    h.render();
    h.sc.scrollTop = 1600;
    h.detach();
    expect(h.state().nodeScrollTop).toBe(1600);
    expect(h.tbody.innerHTML).toBe('');
    h.attach();
    expect(h.sc.scrollTop).toBe(1600);
    expect(h.renderedStart()).toBe(Math.max(0, Math.floor(1600 / ROW_H) - 6));
    expect(h.spacers().length).toBeGreaterThan(0);
    expect(h.state().nodeViewDetached).toBe(false);
  });

  it('接近底部 → 返回仍接近底部且不越界', () => {
    const h = makeSandbox(Array.from({ length: 5000 }, () => mkNode()));
    h.render();
    const max = h.sc.scrollHeight - h.sc.clientHeight;
    h.sc.scrollTop = max - 10;
    h.detach();
    h.attach();
    expect(h.sc.scrollTop).toBe(max - 10);
    expect(h.sc.scrollTop).toBeLessThanOrEqual(max);
  });

  it('detach 时滚动容器不存在不抛异常', () => {
    const h = makeSandbox([mkNode()]);
    const doc = h.sandbox.document as { getElementById: (id: string) => unknown };
    const original = doc.getElementById;
    doc.getElementById = (id: string) => (id === 'nodesScroll' ? null : original(id));
    expect(() => h.detach()).not.toThrow();
  });

  it('连续 5 次往返无累积偏移', () => {
    const h = makeSandbox(Array.from({ length: 5000 }, () => mkNode()));
    h.render();
    const tops = [1000, 2000, 3000, 4000, 5000];
    for (const t of tops) {
      h.sc.scrollTop = t;
      h.detach();
      h.attach();
      expect(h.sc.scrollTop).toBe(t);
      expect(h.state().nodeScrollTop).toBe(t);
    }
  });

  it('往返多次不重复绑定滚动事件', () => {
    const h = makeSandbox(Array.from({ length: 500 }, () => mkNode()));
    h.render();
    for (let i = 0; i < 5; i++) { h.sc.scrollTop = 640 * i; h.detach(); h.attach(); }
    expect(h.stats.bindCalls).toBe(1);
    expect(h.sc.listeners.scroll).toBe(1);
  });

  it('返回时按最新搜索与数据重建，位置按新结果夹紧', () => {
    const nodes = Array.from({ length: 5000 }, (_, i) => mkNode({ name: i === 0 ? 'UNIQUE' : `N-${i}` }));
    const h = makeSandbox(nodes);
    h.render();
    h.sc.scrollTop = 200000;
    h.detach();
    // detach 期间搜索提交 + 数据变化（只剩 1 条）
    h.state().nodeSearchCommitted = 'UNIQUE';
    h.attach();
    expect(h.state().nodeView.items.length).toBe(1);
    expect(h.sc.scrollTop).toBe(0);
    expect(h.state().nodeScrollTop).toBe(0);
  });
});

describe('P0-C3：搜索 / 筛选 / 排序', () => {
  it('scrollNodesToTop 同时归零内存态与真实 scrollTop', () => {
    const h = makeSandbox(Array.from({ length: 500 }, () => mkNode()));
    h.render();
    h.sc.scrollTop = 3000;
    h.top();
    expect(h.sc.scrollTop).toBe(0);
    expect(h.state().nodeScrollTop).toBe(0);
  });

  it('detached 时 scrollNodesToTop 只改内存态、不写隐藏 DOM', () => {
    const h = makeSandbox(Array.from({ length: 500 }, () => mkNode()));
    h.render();
    h.sc.scrollTop = 3000;
    h.detach();
    h.sc.scrollTop = 999;
    h.top();
    expect(h.state().nodeScrollTop).toBe(0);
    expect(h.sc.scrollTop).toBe(999);
  });

  it('搜索提交后返回位置为 0', () => {
    const nodes = Array.from({ length: 500 }, () => mkNode());
    const h = makeSandbox(nodes);
    h.render();
    h.sc.scrollTop = 3000;
    h.top();
    h.state().nodeSearchCommitted = 'NODE-1';
    h.render();
    expect(h.sc.scrollTop).toBe(0);
    expect(h.state().nodeScrollTop).toBe(0);
  });

  it('排序保留滚动位置（不调用 scrollNodesToTop）', () => {
    const nodes = Array.from({ length: 500 }, (_, i) => mkNode({ latency: 500 - i }));
    const h = makeSandbox(nodes);
    h.render();
    h.sc.scrollTop = 3200;
    h.state().nodeScrollTop = 3200;
    // 改变排序（模拟 sortNodes：只改排序字段后 renderNodes，不归零）
    (h.el('nodeSort') as FakeEl).value = 'latency-desc';
    h.render();
    expect(h.sc.scrollTop).toBe(3200);
    expect(h.state().nodeScrollTop).toBe(3200);
  });
});

describe('P0-C3：virtual / full 差异', () => {
  it('virtual：先建 spacer 再写 scrollTop，窗口与 spacer 正确', () => {
    const h = makeSandbox(Array.from({ length: 5000 }, () => mkNode()));
    h.render();
    h.sc.scrollTop = 1600;
    h.detach();
    h.attach();
    const sp = h.spacers();
    expect(sp.length).toBeGreaterThan(0);
    const start = h.renderedStart();
    const total = sp.reduce((a, b) => a + b, 0) + h.rowCount() * ROW_H;
    expect(total).toBe(5000 * ROW_H);
    expect(sp[0]).toBe(start * ROW_H);
  });

  it('full：完整 DOM 建立后恢复位置', () => {
    const h = makeSandbox(Array.from({ length: 300 }, () => mkNode()), { mode: 'full' });
    h.render();
    expect(h.rowCount()).toBe(300);
    h.sc.scrollTop = 3200;
    h.detach();
    h.attach();
    expect(h.rowCount()).toBe(300);
    expect(h.sc.scrollTop).toBe(3200);
  });

  it('full 结果变短时恢复值夹紧', () => {
    const h = makeSandbox(Array.from({ length: 300 }, () => mkNode()), { mode: 'full' });
    h.render();
    h.sc.scrollTop = h.sc.scrollHeight - h.sc.clientHeight;
    h.detach();
    h.state().nodes.splice(0, 290);
    h.attach();
    const max = Math.max(0, h.sc.scrollHeight - h.sc.clientHeight);
    expect(h.sc.scrollTop).toBeLessThanOrEqual(max);
  });

  it('virtual 与 full 切换后恢复仍按当前模式', () => {
    const h = makeSandbox(Array.from({ length: 200 }, () => mkNode()));
    h.render();
    h.sc.scrollTop = 1280;
    h.detach();
    h.setMode('full');
    h.attach();
    expect(h.rowCount()).toBe(200);
    expect(h.sc.scrollTop).toBe(1280);
  });
});

describe('P0-C3：滚动条同步', () => {
  it('thumb 位置与原生 scrollTop 比例一致', () => {
    const h = makeSandbox(Array.from({ length: 5000 }, () => mkNode()));
    h.render();
    h.sc.scrollTop = 1600;
    h.detach();
    h.attach();
    const thumb = h.el('nodesScrollThumb') as FakeEl;
    const max = h.sc.scrollHeight - h.sc.clientHeight;
    const railH = (h.el('nodesScrollRail') as FakeEl).clientHeight || 764;
    const th = Math.max(28, Math.round(railH * (h.sc.clientHeight / h.sc.scrollHeight)));
    const travel = railH - th;
    const expected = +(((h.sc.scrollTop / max) * travel).toFixed(1));
    expect(+thumb.dataset.translateY).toBe(expected);
  });
});
