/**
 * P0-C2：节点页面 DOM 生命周期（detach / attach）单元测试。
 *
 * 从 public/index.html 抽取 renderNodes / detachNodePage / attachNodePage 及其依赖，
 * 在 vm 沙箱里用可观测的 tbody / rAF / 滚动条桩验证：
 * - detach 只清 tbody，保留容器与滚动条；
 * - 业务数据与搜索状态不被清理；
 * - detach 期间 renderNodes / rAF / 搜索 / 锁定 / 移出 / 测速都不写 DOM；
 * - attach 后按当前模式重建（virtual 24 行、full 全部行）；
 * - 滚动条事件不重复绑定。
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
};

function fakeEl(id: string): FakeEl {
  return {
    id,
    value: '',
    textContent: '',
    innerHTML: '',
    display: '',
    scrollTop: 0,
    scrollHeight: 0,
    clientHeight: 600,
    style: { setProperty: () => {} },
    classList: { add: () => {}, remove: () => {}, toggle: () => {}, contains: () => false },
    dataset: {},
    listeners: {},
    addEventListener: (t: string) => { (fakeEl as unknown as { _noop?: number })._noop = 0; void t; },
  };
}

function makeSandbox(nodes: Array<Record<string, unknown>>, opts: { mode?: 'virtual' | 'full' } = {}) {
  const els = new Map<string, FakeEl>();
  const el = (id: string) => {
    let e = els.get(id);
    if (!e) { e = fakeEl(id); els.set(id, e); }
    return e;
  };
  for (const id of ['nodesScroll', 'nodesTableBody', 'nodesEmpty', 'nodeHealthFilter', 'nodeProtocolFilter', 'nodeSort', 'nodeListCount', 'latencySortMark']) el(id);
  const card = fakeEl('card');
  const rafQueue = new Map<number, () => void>();
  const cancelled: number[] = [];
  let rafId = 0;
  const stats = { bindCalls: 0 };
  const sandbox: Record<string, unknown> = {
    NODE_VISIBLE_ROWS: 12,
    NODE_RENDER_MODE: opts.mode || 'virtual',
    // 每次调用都像真实代码一样自己判断 dataset.bound，用于验证“不重复绑定”
    bindNodeScrollbar: () => {
      const rail = el('nodesScrollRail');
      if (rail.dataset.bound === '1') return;
      rail.dataset.bound = '1';
      stats.bindCalls++;
      const sc = el('nodesScroll');
      sc.listeners.scroll = (sc.listeners.scroll || 0) + 1;
    },
    syncNodeScrollMetrics: () => {},
    syncNodeScrollbar: () => {},
    scrollNodesToTop: () => {},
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
    VIRTUAL_BLOCK,
    extractFunction('renderNodes'),
    extractFunction('detachNodePage'),
    extractFunction('attachNodePage'),
  ].join('\n'), sandbox);
  // 渲染模式是脚本里的 let 绑定，不能通过 sandbox 属性直接改；用 vm 在原作用域里切换
  vm.runInContext(`NODE_RENDER_MODE = ${JSON.stringify(opts.mode || 'virtual')};`, sandbox);
  return { sandbox, els, el, card, rafQueue, cancelled, stats, setMode: (m: string) => vm.runInContext(`NODE_RENDER_MODE = ${JSON.stringify(m)};`, sandbox) };
}

let seq = 0;
beforeEach(() => { seq = 0; });

function mkNode(over: Record<string, unknown> = {}): Record<string, unknown> {
  seq++;
  return {
    fingerprint: `fp-${seq}`,
    name: `NODE-${String(seq).padStart(4, '0')}`,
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

const rows = (html: string) => (html.match(/class="nd-nm-name"/g) || []).length;

describe('P0-C2：detach 清理范围', () => {
  it('离开节点页清空 tbody，容器/表头/滚动条保留', () => {
    const nodes = Array.from({ length: 5000 }, () => mkNode());
    const h = makeSandbox(nodes);
    (h.sandbox.renderNodes as () => void)();
    const tbody = h.el('nodesTableBody');
    expect(rows(tbody.innerHTML)).toBe(24);
    (h.sandbox.detachNodePage as () => void)();
    expect(tbody.innerHTML).toBe('');
    expect((h.sandbox.state as { nodeViewDetached: boolean }).nodeViewDetached).toBe(true);
    // 静态元素未被删除（同一个对象仍然存在）
    expect(h.el('nodesScroll').id).toBe('nodesScroll');
    expect(h.el('nodesTableBody').id).toBe('nodesTableBody');
  });

  it('重复 detach 是安全的且不会清空业务数据', () => {
    const nodes = [mkNode({ locked: true }), mkNode({ excluded: true })];
    const h = makeSandbox(nodes);
    (h.sandbox.renderNodes as () => void)();
    const s = h.sandbox.state as { nodes: unknown[]; nodeSearchCommitted: string; nodeHealth: object };
    s.nodeSearchCommitted = 'NODE';
    (h.sandbox.detachNodePage as () => void)();
    (h.sandbox.detachNodePage as () => void)();
    expect(s.nodes.length).toBe(2);
    expect((s.nodes[0] as { locked: boolean }).locked).toBe(true);
    expect((s.nodes[1] as { excluded: boolean }).excluded).toBe(true);
    expect(s.nodeSearchCommitted).toBe('NODE');
      });

  it('DOM 元素不存在时 detach 不抛异常', () => {
    const h = makeSandbox([mkNode()]);
    h.els.delete('nodesTableBody');
    const doc = h.sandbox.document as { getElementById: (id: string) => unknown };
    const original = doc.getElementById;
    doc.getElementById = (id: string) => (id === 'nodesTableBody' ? null : original(id));
    expect(() => (h.sandbox.detachNodePage as () => void)()).not.toThrow();
  });
});

describe('P0-C2：detach 期间渲染保护', () => {
  it('detach 后 renderNodes 不写 tbody，只置 nodeDirty', () => {
    const h = makeSandbox(Array.from({ length: 500 }, () => mkNode()));
    (h.sandbox.renderNodes as () => void)();
    (h.sandbox.detachNodePage as () => void)();
    (h.sandbox.renderNodes as () => void)();
    expect(h.el('nodesTableBody').innerHTML).toBe('');
    expect((h.sandbox.state as { nodeDirty: boolean }).nodeDirty).toBe(true);
  });

  it('detach 后 scheduleNodeWindowRender 不再创建 rAF', () => {
    const h = makeSandbox(Array.from({ length: 500 }, () => mkNode()));
    (h.sandbox.detachNodePage as () => void)();
    (h.sandbox.scheduleNodeWindowRender as () => void)();
    expect(h.rafQueue.size).toBe(0);
  });

  it('detach 会取消待执行 rAF，迟到回调也不会渲染', () => {
    const h = makeSandbox(Array.from({ length: 500 }, () => mkNode()));
    (h.sandbox.scheduleNodeWindowRender as () => void)();
    expect(h.rafQueue.size).toBe(1);
    const [id, fn] = [...h.rafQueue.entries()][0];
    (h.sandbox.detachNodePage as () => void)();
    expect(h.cancelled).toContain(id);
    // 即使回调仍被执行，也必须被生命周期检查拦住
    fn();
    expect(h.el('nodesTableBody').innerHTML).toBe('');
  });

  it('detach 后 renderNodeWindow 直接返回', () => {
    const h = makeSandbox(Array.from({ length: 500 }, () => mkNode()));
    (h.sandbox.renderNodes as () => void)();
    const htmlBefore = h.el('nodesTableBody').innerHTML;
    (h.sandbox.detachNodePage as () => void)();
    (h.sandbox.renderNodeWindow as (t?: number) => void)(120);
    expect(h.el('nodesTableBody').innerHTML).toBe('');
    expect(htmlBefore).not.toBe('');
    expect((h.sandbox.state as { nodeDirty: boolean }).nodeDirty).toBe(true);
  });

  it('full 模式 detach 后同样禁止写入', () => {
    const h = makeSandbox(Array.from({ length: 300 }, () => mkNode()), { mode: 'full' });
    (h.sandbox.renderNodes as () => void)();
    expect(rows(h.el('nodesTableBody').innerHTML)).toBe(300);
    (h.sandbox.detachNodePage as () => void)();
    expect(h.el('nodesTableBody').innerHTML).toBe('');
    (h.sandbox.renderNodes as () => void)();
    expect(h.el('nodesTableBody').innerHTML).toBe('');
  });
});

describe('P0-C2：返回节点页重建', () => {
  it('attach 后 virtual 模式恢复 24 行 + 1 spacer', () => {
    const h = makeSandbox(Array.from({ length: 5000 }, () => mkNode()));
    (h.sandbox.renderNodes as () => void)();
    (h.sandbox.detachNodePage as () => void)();
    expect(h.el('nodesTableBody').innerHTML).toBe('');
    (h.sandbox.attachNodePage as () => boolean)();
    const html = h.el('nodesTableBody').innerHTML;
    expect(rows(html)).toBe(24);
    expect((html.match(/nd-spacer/g) || []).length).toBe(1);
    expect((h.sandbox.state as { nodeViewDetached: boolean }).nodeViewDetached).toBe(false);
    expect((h.sandbox.state as { nodeDirty: boolean }).nodeDirty).toBe(false);
  });

  it('full 模式 detach 后返回按全量重建', () => {
    const h = makeSandbox(Array.from({ length: 300 }, () => mkNode()), { mode: 'full' });
    (h.sandbox.renderNodes as () => void)();
    (h.sandbox.detachNodePage as () => void)();
    (h.sandbox.attachNodePage as () => boolean)();
    expect(rows(h.el('nodesTableBody').innerHTML)).toBe(300);
  });

  it('detach 期间业务数据变化（锁定/移出/搜索）在返回时体现', () => {
    const nodes = [mkNode({ name: 'ALPHA' }), mkNode({ name: 'BETA' }), mkNode({ name: 'GAMMA' })];
    const h = makeSandbox(nodes);
    (h.sandbox.renderNodes as () => void)();
    (h.sandbox.detachNodePage as () => void)();
    const s = h.sandbox.state as { nodes: Array<Record<string, unknown>>; nodeSearchCommitted: string };
    s.nodes[0].locked = true;
    s.nodes[1].excluded = true;
    s.nodeSearchCommitted = 'ALPHA';
    (h.sandbox.attachNodePage as () => boolean)();
    const html = h.el('nodesTableBody').innerHTML;
    expect(rows(html)).toBe(1);
    expect(html).toContain('ALPHA');
    expect(html).toContain('已锁定');
  });

  it('attach 不会重复绑定滚动条事件', () => {
    const h = makeSandbox(Array.from({ length: 500 }, () => mkNode()));
    (h.sandbox.renderNodes as () => void)();
    (h.sandbox.detachNodePage as () => void)();
    (h.sandbox.attachNodePage as () => boolean)();
    (h.sandbox.detachNodePage as () => void)();
    (h.sandbox.attachNodePage as () => boolean)();
    expect(h.stats.bindCalls).toBe(1);
    expect(h.el('nodesScroll').listeners.scroll).toBe(1);
    expect(h.el('nodesScrollRail').dataset.bound).toBe('1');
  });
});

describe('P0-C2：无数据与空视图', () => {
  it('节点为空时 detach/attach 正常', () => {
    const h = makeSandbox([]);
    (h.sandbox.renderNodes as () => void)();
    (h.sandbox.detachNodePage as () => void)();
    (h.sandbox.attachNodePage as () => boolean)();
    expect(h.el('nodesTableBody').innerHTML).toBe('');
  });

  it('detach 后节点数据清空，attach 仍安全', () => {
    const h = makeSandbox([mkNode()]);
    (h.sandbox.renderNodes as () => void)();
    (h.sandbox.detachNodePage as () => void)();
    (h.sandbox.state as { nodes: unknown[] }).nodes = [];
    (h.sandbox.attachNodePage as () => boolean)();
    expect(h.el('nodesTableBody').innerHTML).toBe('');
  });
});
