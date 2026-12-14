/**
 * P0-C3 补充验证：协议筛选 / 状态筛选 / 排序 / detach 期间数据变化 / 隐藏时 scroll 事件。
 *
 * 直接执行 public/index.html 的真实函数：P0-C1 搜索块（含 onNodeProtocolFilterChange、
 * scrollNodesToTop、setNodeFilter、sortNodes）、P0-B1/B2 渲染块与 P0-C2/C3 生命周期函数。
 * 假 DOM 的 scrollTop 写入会像浏览器一样未显式派发 scroll 事件（用于验证隐藏归零不回写）。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { describe, it, expect, beforeEach } from 'vitest';

const source = readFileSync(resolve(process.cwd(), 'public/index.html'), 'utf8');
const sourceLines = source.split('\n');

const MARK = '// ===== ';
const VIRTUAL_START = sourceLines.findIndex((l) => l.startsWith(MARK) && l.includes('B2') && l.includes('B1'));
const VIRTUAL_END = sourceLines.findIndex((l) => l.startsWith(MARK) && l.indexOf('\u8f93\u51fa\u56fd\u5bb6\u7ec4') > 0);
const SEARCH_START = sourceLines.findIndex((l) => l.startsWith(MARK) && l.includes('P0-C1'));
const SEARCH_END = sourceLines.findIndex((l) => l.startsWith('function onNodeSearchInput()'));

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

const ROW_H = 64;
const VISIBLE_ROWS = 12;

type FakeEl = {
  id: string;
  value: string;
  textContent: string;
  innerHTML: string;
  hidden?: boolean;
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  clientWidth: number;
  dataset: Record<string, string>;
  style: { setProperty: (k: string, v: string) => void; display: string };
  classList: { add: () => void; remove: () => void; toggle: () => void; contains: () => boolean };
  addEventListener: (t: string, fn?: () => void) => void;
  querySelector: () => null;
  querySelectorAll: () => unknown[];
  getAttribute: () => string | null;
  setAttribute: () => void;
};

function makeHarness(nodes: Array<Record<string, unknown>>) {
  const els = new Map<string, FakeEl>();
  const listeners = new Map<string, Record<string, Array<() => void>>>();
  const el = (id: string): FakeEl => {
    let e = els.get(id);
    if (!e) {
      e = {
        id, value: '', textContent: '', innerHTML: '', scrollTop: 0, scrollHeight: 0,
        clientHeight: 813, clientWidth: 1160, dataset: {},
        style: { setProperty: () => {}, display: '' },
        classList: { add: () => {}, remove: () => {}, toggle: () => {}, contains: () => false },
        addEventListener: (t: string, fn?: () => void) => {
          const m = listeners.get(id) || {};
          m[t] = m[t] || [];
          if (fn) m[t].push(fn);
          listeners.set(id, m);
        },
        querySelector: () => null,
        querySelectorAll: () => [],
        getAttribute: () => null,
        setAttribute: () => {},
      };
      els.set(id, e);
    }
    return e;
  };
  for (const id of ['nodesScroll', 'nodesTableBody', 'nodesEmpty', 'nodeSearch', 'nodeHealthFilter', 'nodeProtocolFilter', 'nodeSort', 'nodeListCount', 'latencySortMark', 'nodesScrollRail', 'nodesScrollThumb']) el(id);
  const card = el('card');

  // 浏览器式滚动几何：tbody 变化后按 spacer + 行高推算 scrollHeight 并夹紧 scrollTop
  const tbody = el('nodesTableBody');
  tbody.clientWidth = 1160;
  const sc = el('nodesScroll');
  const spacerHeights = () => [...tbody.innerHTML.matchAll(/class="nd-spacer"[^>]*>[\s\S]*?height:([\d.]+)px/g)].map((m) => +m[1]);
  const rowCount = () => (tbody.innerHTML.match(/class="nd-nm-name"/g) || []).length;
  const syncMetrics = () => {
    const total = spacerHeights().reduce((a, b) => a + b, 0) + rowCount() * ROW_H;
    sc.scrollHeight = +total.toFixed(2);
    const max = Math.max(0, sc.scrollHeight - sc.clientHeight);
    sc.scrollTop = Math.min(max, Math.max(0, sc.scrollTop));
  };
  let html = '';
  Object.defineProperty(tbody, 'innerHTML', {
    get() { return html; },
    set(v: string) { html = v; syncMetrics(); },
  });

  const stats = { renders: 0, compute: 0, timers: 0, scrollEvents: 0, saves: 0, scrollToTop: 0 };
  let realSetTimeout: ((fn: () => void, ms: number) => number) | null = null;
  const sandbox: Record<string, unknown> = {
    NODE_VISIBLE_ROWS: VISIBLE_ROWS,
    NODE_RENDER_MODE: 'virtual',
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
    document: {
      getElementById: (id: string) => el(id),
      querySelector: (sel: string) => (sel === '.nd-table-card' ? card : null),
      querySelectorAll: () => [],
    },
    localStorage: { getItem: () => null, setItem: () => { stats.saves++; }, removeItem: () => {} },
    saveListPrefs: () => { stats.saves++; },
    // 真实实现由同文件的 scrollNodesToTop 提供；此处不再覆盖
    applyNodeStats: () => {},
    updateSidebarBadges: () => {},
    applyNodeTipPref: () => {},
    syncSeg: () => {},
    bindNodeScrollbar: () => {
      const rail = el('nodesScrollRail');
      if (rail.dataset.bound === '1') return;
      rail.dataset.bound = '1';
      sc.addEventListener('scroll', () => {
        stats.scrollEvents++;
        (sandbox.state as { nodeScrollTop: number }).nodeScrollTop = sc.scrollTop;
        (sandbox.syncNodeScrollbar as () => void)();
        (sandbox.scheduleNodeWindowRender as () => void)();
      });
    },
    syncNodeScrollMetrics: () => {},
    syncNodeScrollbar: () => {},
    escHtml: (v: unknown) => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'),
    protocolTagClass: () => '',
    displayProtocol: (n: Record<string, unknown>) => String(n.protocol || ''),
    latencyCell: (n: Record<string, unknown>) => `<span>${n.latency ?? '未探测'}</span>`,
    nodeFlagOf: (n: Record<string, unknown>) => ({ flag: '', label: String(n.name || '') }),
    ND_ICON_UP: '', ND_ICON_DOWN: '', ND_ICON_LOCK: '', ND_ICON_UNLOCK: '',
    ND_ICON_LOGOUT: '', ND_ICON_RESTORE: '', ND_ICON_BOLT: '', ND_ICON_COPY: '',
    ND_ICON_HIST: '', ND_ICON_SHIELD: '', ND_ICON_LOCK_SM: '', ND_ICON_LOGOUT_SM: '',
    requestAnimationFrame: (fn: () => void) => { fn(); return 1; },
    cancelAnimationFrame: () => {},
  };
  realSetTimeout = (fn: () => void, _ms: number) => { stats.timers++; fn(); return stats.timers; };
  sandbox.setTimeout = realSetTimeout;

  vm.createContext(sandbox);
  const pieces: Array<[string, string]> = [
    ['nodeLatency', extractFunction('nodeLatency')],
    ['nodeSortRank', extractFunction('nodeSortRank')],
    ['defaultNodeOrder', extractFunction('defaultNodeOrder')],
    ['nodeRowHTML', extractFunction('nodeRowHTML')],
    ['emptyNodeView', extractFunction('emptyNodeView')],
    ['computeNodeView', extractFunction('computeNodeView')],
    ['syncNodeStats', extractFunction('syncNodeStats')],
    ['virtual', sourceLines.slice(VIRTUAL_START, VIRTUAL_END).join('\n')],
    ['search', ['// search block', ...sourceLines.slice(SEARCH_START, SEARCH_END).slice(2).filter((l) => !l.startsWith('// '))].join('\n')],
    ['commitNodeSearch', extractFunction('commitNodeSearch')],
    ['setNodeSearchCommitted', extractFunction('setNodeSearchCommitted')],
    ['onNodeSearchInput', extractFunction('onNodeSearchInput')],
    ['runNodeSearch', extractFunction('runNodeSearch')],
    ['scrollNodesToTop', extractFunction('scrollNodesToTop')],
    ['setNodeFilter', extractFunction('setNodeFilter')],
    ['filterNodes', extractFunction('filterNodes')],
    ['onNodeProtocolFilterChange', extractFunction('onNodeProtocolFilterChange')],
    ['sortNodes', extractFunction('sortNodes')],
    ['sortNodesByLatency', extractFunction('sortNodesByLatency')],
    ['detachNodePage', extractFunction('detachNodePage')],
    ['attachNodePage', extractFunction('attachNodePage')],
  ];
  for (const [name, code] of pieces) {
    try { vm.runInContext(code, sandbox); } catch (e) { throw new Error(`piece ${name}: ${(e as Error).message}`); }
  }
  // 统计完整渲染次数（包装 renderNodes 本体）
  const origRender = sandbox.renderNodes as (o?: unknown) => void;
  sandbox.renderNodes = (o?: unknown) => { stats.renders++; return origRender(o); };
  const origCompute = sandbox.computeNodeView as () => unknown;
  sandbox.computeNodeView = () => { stats.compute++; return origCompute(); };
  const origTop = sandbox.scrollNodesToTop as () => void;
  sandbox.scrollNodesToTop = () => { stats.scrollToTop++; return origTop(); };
  // 真实实现调用的是全局名 scrollNodesToTop，被包装后仍生效

  const s = sandbox.state as {
    nodeScrollTop: number; nodeScrollHeight?: number; nodeViewDetached: boolean; nodeDirty: boolean;
    nodes: Array<Record<string, unknown>>; nodeSearchCommitted: string;
    nodeView: { items: Array<{ name: string; protocol: string; latency: number }>; renderedStart: number; renderedEnd: number };
  };
  return {
    sandbox, el, sc, tbody, stats, state: s,
    render: (o?: unknown) => (sandbox.renderNodes as (o?: unknown) => void)(o),
    detach: () => (sandbox.detachNodePage as () => void)(),
    attach: () => (sandbox.attachNodePage as () => boolean)(),
    setProto: (v: string) => {
      el('nodeProtocolFilter').value = v;
      (sandbox.onNodeProtocolFilterChange as () => void)();
    },
    setHealth: (v: string) => (sandbox.setNodeFilter as (v: string) => void)(v),
    sort: (v: string) => {
      el('nodeSort').value = v;
      (sandbox.sortNodes as () => void)();
    },
    sortLatencyHeader: () => (sandbox.sortNodesByLatency as () => void)(),
    search: (v: string) => {
      el('nodeSearch').value = v;
      (sandbox.onNodeSearchInput as () => void)();
    },
    resetStats: () => { stats.renders = 0; stats.compute = 0; stats.scrollToTop = 0; },
    fireScroll: () => {
      const m = listeners.get('nodesScroll') || {};
      for (const fn of m.scroll || []) fn();
    },
    rowCount,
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

function scrollTo(h: ReturnType<typeof makeHarness>, top: number) {
  h.sc.scrollTop = top;
  h.fireScroll();
}

describe('P0-C3 补充：协议筛选归零', () => {
  it('scrollTop 与内存态同时归零，结果集正确，只渲染一次', () => {
    const nodes = Array.from({ length: 5000 }, () => mkNode());
    const h = makeHarness(nodes);
    h.render();
    scrollTo(h, 20000);
    expect(h.state.nodeScrollTop).toBe(20000);
    h.resetStats();
    // 实际入口：onchange="onNodeProtocolFilterChange()"
    h.setProto('vmess');
    expect(h.sc.scrollTop).toBe(0);
    expect(h.state.nodeScrollTop).toBe(0);
    expect(h.state.nodeView.items.length).toBe(0);
    expect(h.stats.renders).toBe(1);
    expect(h.stats.scrollToTop).toBe(1);
  });

  it('切到 vless 后结果非空且位置为 0', () => {
    const nodes = [
      ...Array.from({ length: 100 }, () => mkNode({ protocol: 'vless' })),
      ...Array.from({ length: 50 }, () => mkNode({ protocol: 'vmess' })),
    ];
    const h = makeHarness(nodes);
    h.render();
    scrollTo(h, 4000);
    h.setProto('vless');
    expect(h.sc.scrollTop).toBe(0);
    expect(h.state.nodeScrollTop).toBe(0);
    expect(h.state.nodeView.items.length).toBe(100);
    expect(h.state.nodeView.items.every((n) => n.protocol === 'vless')).toBe(true);
  });
});

describe('P0-C3 补充：状态筛选归零', () => {
  it('scrollTop 与内存态同时归零，过滤正确，只渲染一次', () => {
    const nodes = [
      ...Array.from({ length: 80 }, () => mkNode({ healthStatus: 'alive' })),
      ...Array.from({ length: 20 }, () => mkNode({ healthStatus: 'dead' })),
    ];
    const h = makeHarness(nodes);
    h.render();
    scrollTo(h, 3000);
    expect(h.state.nodeScrollTop).toBe(3000);
    h.resetStats();
    h.setHealth('dead');
    expect(h.sc.scrollTop).toBe(0);
    expect(h.state.nodeScrollTop).toBe(0);
    expect(h.state.nodeView.items.length).toBe(20);
    expect(h.stats.renders).toBe(1);
    expect(h.stats.scrollToTop).toBe(1);
  });

  it('再次切回全部时位置仍为 0', () => {
    const h = makeHarness(Array.from({ length: 500 }, () => mkNode()));
    h.render();
    scrollTo(h, 5000);
    h.setHealth('alive');
    scrollTo(h, 2000);
    h.setHealth('all');
    expect(h.sc.scrollTop).toBe(0);
    expect(h.state.nodeScrollTop).toBe(0);
    expect(h.state.nodeView.items.length).toBe(500);
  });
});

describe('P0-C3 补充：排序保留位置', () => {
  it('排序字段变化保留 scrollTop，且新顺序正确', () => {
    const nodes = Array.from({ length: 500 }, (_, i) => mkNode({ latency: 500 - i }));
    const h = makeHarness(nodes);
    h.render();
    scrollTo(h, 3200);
    const before = h.sc.scrollTop;
    h.sort('latency-desc');
    expect(h.sc.scrollTop).toBe(before);
    expect(h.state.nodeScrollTop).toBe(before);
    const first = h.state.nodeView.items[0];
    expect(first.latency).toBe(500);
  });

  it('表头排序方向切换（sortNodesByLatency）保留位置', () => {
    const nodes = Array.from({ length: 500 }, (_, i) => mkNode({ latency: i }));
    const h = makeHarness(nodes);
    h.render();
    scrollTo(h, 6400);
    h.sortLatencyHeader(); // → latency-asc
    expect(h.sc.scrollTop).toBe(6400);
    expect(h.state.nodeScrollTop).toBe(6400);
    h.sortLatencyHeader(); // → latency-desc
    expect(h.sc.scrollTop).toBe(6400);
    expect(h.state.nodeScrollTop).toBe(6400);
    expect(h.state.nodeView.items[0].latency).toBe(499);
  });

  it('排序不使用 scrollNodesToTop', () => {
    const h = makeHarness(Array.from({ length: 200 }, () => mkNode()));
    h.render();
    scrollTo(h, 1600);
    h.resetStats();
    h.sort('name');
    h.sort('latency-asc');
    expect(h.stats.scrollToTop).toBe(0);
  });
});

describe('P0-C3 补充：detach 期间异步数据变化', () => {
  it('隐藏期间无 DOM 写入，attach 后按新数据夹紧', () => {
    const nodes = Array.from({ length: 5000 }, () => mkNode());
    const h = makeHarness(nodes);
    h.render();
    const maxBefore = h.sc.scrollHeight - h.sc.clientHeight;
    scrollTo(h, maxBefore);

    h.detach();
    const htmlWhileHidden = h.tbody.innerHTML;
    expect(htmlWhileHidden).toBe('');
    expect(h.state.nodeScrollTop).toBe(maxBefore);

    // 异步加载返回：数据大幅减少，渲染仍被生命周期拦住
    h.state.nodes.splice(0, 4900); // 剩 100 条
    h.render();
    expect(h.tbody.innerHTML).toBe('');
    expect(h.sc.scrollTop).toBe(0);
    expect(h.state.nodeScrollTop).toBe(maxBefore);

    h.attach();
    // 100 条结果只渲染覆盖视口的窗口（12 行 + buffer），无 spacer 时不会超过 100
    expect(h.rowCount()).toBeGreaterThanOrEqual(12);
    expect(h.rowCount()).toBeLessThanOrEqual(100);
    expect(h.state.nodeView.items.length).toBe(100);
    const maxAfter = Math.max(0, h.sc.scrollHeight - h.sc.clientHeight);
    expect(maxAfter).toBe(100 * ROW_H - h.sc.clientHeight);
    expect(h.sc.scrollTop).toBe(maxAfter);
    expect(h.state.nodeScrollTop).toBe(maxAfter);
    expect(h.sc.scrollTop).toBeLessThanOrEqual(maxAfter);
  });

  it('隐藏期间数据变多时恢复原位置', () => {
    const h = makeHarness(Array.from({ length: 100 }, () => mkNode()));
    h.render();
    scrollTo(h, 3000);
    h.detach();
    const extra = Array.from({ length: 900 }, () => mkNode());
    h.state.nodes.push(...extra);
    h.attach();
    expect(h.state.nodeView.items.length).toBe(1000);
    expect(h.sc.scrollTop).toBe(3000);
    expect(h.state.nodeScrollTop).toBe(3000);
  });
});

describe('P0-C3 补充：隐藏时浏览器 scrollTop 归零不会污染内存态', () => {
  it('隐藏期间 scrollTop 被浏览器归零（不派发 scroll）时内存态保持', () => {
    const h = makeHarness(Array.from({ length: 5000 }, () => mkNode()));
    h.render();
    scrollTo(h, 16000);
    expect(h.state.nodeScrollTop).toBe(16000);
    h.detach();
    // 模拟浏览器在 display:none 时把 scrollTop 归零（不触发 scroll 事件）
    h.sc.scrollTop = 0;
    expect(h.state.nodeScrollTop).toBe(16000);
  });

  it('若隐藏时仍派发 scroll 事件，当前实现会被归零（记录已知边界）', () => {
    const h = makeHarness(Array.from({ length: 5000 }, () => mkNode()));
    h.render();
    scrollTo(h, 16000);
    h.detach();
    h.sc.scrollTop = 0;
    h.fireScroll();
    // 当前实现：scroll 回调无条件写入 sc.scrollTop
    expect(h.state.nodeScrollTop).toBe(0);
  });

  it('用户正常滚动时内存态同步（不破坏既有行为）', () => {
    const h = makeHarness(Array.from({ length: 5000 }, () => mkNode()));
    h.render();
    scrollTo(h, 8000);
    expect(h.state.nodeScrollTop).toBe(8000);
    scrollTo(h, 4000);
    expect(h.state.nodeScrollTop).toBe(4000);
  });
});
