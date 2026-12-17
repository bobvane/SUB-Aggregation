/**
 * P0-B1：节点列表窗口化渲染单元测试。
 *
 * 从 public/index.html 抽取 P0-B1 代码块，在 vm 沙箱里用最小 DOM/状态桩执行，
 * 覆盖窗口索引、spacer 高度、首屏/中段/尾部、搜索/筛选/排序重算、
 * fingerprint 行内操作、full 模式回退与窗口 DOM 行数上限。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { describe, it, expect, beforeEach } from 'vitest';

const source = readFileSync(resolve(process.cwd(), 'public/index.html'), 'utf8');

const START = '// ===== 节点列表：P0-B1 虚拟滚动 + P0-B2 固定行高 =====';
const END = '// ===== 输出国家组';

function extractBlock(): string {
  const start = source.indexOf(START);
  const end = source.indexOf(END, start + 1);
  if (start < 0 || end < 0) throw new Error('P0-B1 block not found');
  return source.slice(start, end);
}

function extractFunction(name: string): string {
  const start = source.indexOf(`function ${name}`);
  if (start < 0) throw new Error(`function ${name} not found`);
  const brace = source.indexOf('{', start);
  let depth = 0;
  for (let i = brace; i < source.length; i++) {
    if (source[i] === '{') depth++;
    else if (source[i] === '}') {
      depth--;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`function ${name} braces not closed`);
}

type FakeElement = {
  value: string;
  textContent: string;
  innerHTML: string;
  hidden: boolean;
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  clientWidth: number;
  style: { display: string; height: string; setProperty: (k: string, v: string) => void };
  classList: { add: () => void; remove: () => void; toggle: () => void; contains: () => boolean };
  dataset: Record<string, string>;
  setAttribute: () => void;
  getAttribute: () => string | null;
  querySelector: () => null;
  querySelectorAll: () => unknown[];
};

function fakeElement(): FakeElement {
  return {
    value: '',
    textContent: '',
    innerHTML: '',
    hidden: false,
    scrollTop: 0,
    scrollHeight: 0,
    clientHeight: 600,
    clientWidth: 1200,
    style: { display: '', height: '', setProperty: () => {} },
    classList: { add: () => {}, remove: () => {}, toggle: () => {}, contains: () => false },
    dataset: {},
    setAttribute: () => {},
    getAttribute: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
  };
}

function makeSandbox(nodes: Array<Record<string, unknown>>) {
  const els = new Map<string, FakeElement>();
  const el = (id: string) => {
    let e = els.get(id);
    if (!e) { e = fakeElement(); els.set(id, e); }
    return e;
  };
  const rafQueue: Array<() => void> = [];
  const stored: Record<string, string> = {};
  const card = fakeElement();
  [
    'nodesScroll', 'nodesTableBody', 'nodesEmpty', 'nodeSearch', 'nodeHealthFilter',
    'nodeProtocolFilter', 'nodeSort', 'nodeListCount', 'nodeRenderMode',
    'nodesScrollRail', 'nodesScrollThumb', 'latencySortMark',
  ].forEach(el);
  const sandbox: Record<string, unknown> = {
    // P0-C1：搜索使用「已提交」值；测试里直接写提交值模拟防抖到期
    commitNodeSearch: () => {},
    NODE_VISIBLE_ROWS: 12,
    scrollNodesToTop: () => {},
    state: {
      nodes,
      nodeHealth: {},
      nodeView: {},
      nodeStats: null,
      nodeLastProbe: 0,
      nodeDirty: false,
      nodeLatencySort: null,
      currentPage: 'nodes',
    },
    document: {
      getElementById: (id: string) => el(id),
      querySelector: (sel: string) => (sel === '.nd-table-card' ? card : null),
      querySelectorAll: () => [],
    },
    localStorage: {
      getItem: (k: string) => (k in stored ? stored[k] : null),
      setItem: (k: string, v: string) => { stored[k] = String(v); },
    },
    requestAnimationFrame: (fn: () => void) => { rafQueue.push(fn); return rafQueue.length; },
    setTimeout: (fn: () => void) => { rafQueue.push(fn); return rafQueue.length; },
    escHtml: (v: unknown) => String(v)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;'),
    syncSeg: () => {},
    protocolTagClass: () => '',
    displayProtocol: (n: Record<string, unknown>) => String(n.protocol || ''),
    latencyCell: (n: Record<string, unknown>) => `<span>${n.latency == null ? '未探测' : n.latency}</span>`,
    nodeFlagOf: (n: Record<string, unknown>) => ({ flag: '', label: String(n.name || '') }),
    updateSidebarBadges: () => {},
    applyNodeStats: () => {},
    applyNodeTipPref: () => {},
    bindNodeScrollbar: () => {},
    syncNodeScrollMetrics: () => {},
    syncNodeScrollbar: () => {},
    ND_ICON_UP: '', ND_ICON_DOWN: '', ND_ICON_LOCK: '', ND_ICON_UNLOCK: '',
    ND_ICON_LOGOUT: '', ND_ICON_RESTORE: '', ND_ICON_BOLT: '', ND_ICON_COPY: '',
    ND_ICON_HIST: '', ND_ICON_SHIELD: '', ND_ICON_LOCK_SM: '', ND_ICON_LOGOUT_SM: '',
  };
  vm.createContext(sandbox);
  vm.runInContext(
    extractFunction('nodeLatency') + '\n'
    + extractFunction('nodeSortRank') + '\n'
    + extractFunction('defaultNodeOrder') + '\n'
    + extractBlock(),
    sandbox,
  );
  const rowH = vm.runInContext('NODE_ROW_H', sandbox) as number;
  return { sandbox, els, el, card, rafQueue, stored, rowH };
}

let seq = 0;
beforeEach(() => { seq = 0; });
function mkNode(over: Record<string, unknown> = {}): Record<string, unknown> {
  seq++;
  const n = seq;
  return {
    fingerprint: `10.0.${Math.floor(n / 250)}.${n % 250}:443:vless`,
    name: `NODE-${String(n).padStart(4, '0')}`,
    server: `10.0.${Math.floor(n / 250)}.${n % 250}`,
    port: 443,
    protocol: 'vless',
    latency: 100,
    healthStatus: 'alive',
    score: 90,
    country: 'HK',
    locked: false,
    dropped: false,
    excluded: false,
    countryExcluded: false,
    tls: true,
    ...over,
  };
}

function dataRowNames(html: string): string[] {
  return [...html.matchAll(/class="nd-nm-name"(?:[^>]*)>([^<]*)<\/div>/g)].map((m) => m[1]);
}

function spacerHeights(html: string): number[] {
  return [...html.matchAll(/class="nd-spacer"[^>]*>[\s\S]*?height:([\d.]+)px/g)].map((m) => Number(m[1]));
}

function rowCount(html: string): number {
  return (html.match(/class="nd-nm-name"/g) || []).length;
}

describe('P0-B1/B2：窗口计算', () => {
  const cases = [500, 2000, 5000];
  for (const total of cases) {
    it(`${total} 节点：首屏窗口`, () => {
      const { sandbox, rowH } = makeSandbox([]);
      const win = (sandbox.computeNodeWindow as (t: number, s: number, h: number, v: number, b: number) => Record<string, number>)(total, 0, rowH, 12, 6);
      expect(win.start).toBe(0);
      expect(win.end).toBe(24);
      expect(win.top).toBe(0);
      expect(win.bottom).toBe((total - 24) * rowH);
      expect(win.totalHeight).toBe(total * rowH);
    });

    it(`${total} 节点：中段窗口上下都有 buffer`, () => {
      const { sandbox, rowH } = makeSandbox([]);
      const win = (sandbox.computeNodeWindow as (t: number, s: number, h: number, v: number, b: number) => Record<string, number>)(total, rowH * 250, rowH, 12, 6);
      expect(win.start).toBe(244);
      expect(win.end).toBe(268);
      expect(win.top).toBe(244 * rowH);
      expect(win.bottom).toBe((total - 268) * rowH);
      expect(win.top + (win.end - win.start) * rowH + win.bottom).toBe(win.totalHeight);
    });

    it(`${total} 节点：尾部窗口能包含最后一行`, () => {
      const { sandbox, rowH } = makeSandbox([]);
      const win = (sandbox.computeNodeWindow as (t: number, s: number, h: number, v: number, b: number) => Record<string, number>)(total, total * rowH, rowH, 12, 6);
      expect(win.end).toBe(total);
      expect(win.bottom).toBe(0);
      expect(win.end - win.start).toBeGreaterThanOrEqual(12);
    });
  }

  it('负数/NaN 输入被安全钳制', () => {
    const { sandbox, rowH } = makeSandbox([]);
    const win = (sandbox.computeNodeWindow as (t: number, s: number, h: number, v: number, b: number) => Record<string, number>)(0, -10, rowH, 12, 6);
    expect(win.start).toBe(0);
    expect(win.end).toBe(0);
    expect(win.totalHeight).toBe(0);
  });
});

describe('P0-B1/B2：窗口渲染', () => {
  it('首屏只渲染可见行 + 上下 buffer', () => {
    const nodes = Array.from({ length: 500 }, () => mkNode());
    const { sandbox, els, rowH } = makeSandbox(nodes);
    (sandbox.renderNodesVirtual as () => void)();
    const tbody = els.get('nodesTableBody')!;
    expect(rowCount(tbody.innerHTML)).toBe(24);
    expect(spacerHeights(tbody.innerHTML)).toEqual([(500 - 24) * rowH]);
    expect(dataRowNames(tbody.innerHTML)[0]).toBe('NODE-0001');
    expect(els.get('nodeListCount')!.textContent).toBe('显示 500 个节点');
  });

  it('中段窗口与 top/bottom spacer 高度正确，无空白', () => {
    const nodes = Array.from({ length: 2000 }, () => mkNode());
    const { sandbox, els, rowH } = makeSandbox(nodes);
    const sc = els.get('nodesScroll')!;
    sc.scrollTop = rowH * 250;
    (sandbox.renderNodesVirtual as () => void)();
    const tbody = els.get('nodesTableBody')!;
    const heights = spacerHeights(tbody.innerHTML);
    expect(heights).toEqual([244 * rowH, (2000 - 268) * rowH]);
    const names = dataRowNames(tbody.innerHTML);
    expect(names.length).toBe(24);
    expect(names[0]).toBe('NODE-0245');
    expect(names[names.length - 1]).toBe('NODE-0268');
  });

  it('尾部窗口最后一行可见且没有 bottom spacer', () => {
    const nodes = Array.from({ length: 5000 }, () => mkNode());
    const { sandbox, els, rowH } = makeSandbox(nodes);
    const sc = els.get('nodesScroll')!;
    sc.scrollTop = 5000 * rowH;
    (sandbox.renderNodesVirtual as () => void)();
    const tbody = els.get('nodesTableBody')!;
    expect(dataRowNames(tbody.innerHTML).at(-1)).toBe('NODE-5000');
    expect(spacerHeights(tbody.innerHTML)).toHaveLength(1);
    expect(spacerHeights(tbody.innerHTML)[0]).toBeLessThan(5000 * rowH);
  });

  it('5000 节点时表格 tbody 行数不超过窗口上限', () => {
    const nodes = Array.from({ length: 5000 }, () => mkNode());
    const { sandbox, els } = makeSandbox(nodes);
    (sandbox.renderNodesVirtual as () => void)();
    const tbody = els.get('nodesTableBody')!;
    expect(rowCount(tbody.innerHTML)).toBeLessThanOrEqual(12 + 6 * 2);
  });

  it('节点数量变化后窗口与空态正确', () => {
    const nodes = Array.from({ length: 12 }, () => mkNode());
    const { sandbox, els } = makeSandbox(nodes);
    (sandbox.renderNodesVirtual as () => void)();
    let tbody = els.get('nodesTableBody')!;
    expect(rowCount(tbody.innerHTML)).toBe(12);
    expect(spacerHeights(tbody.innerHTML)).toEqual([]);

    (sandbox.state as { nodes: unknown[] }).nodes = [];
    (sandbox.renderNodesVirtual as () => void)();
    tbody = els.get('nodesTableBody')!;
    expect(tbody.innerHTML).toBe('');
    expect(els.get('nodesEmpty')!.style.display).toBe('block');
    expect(els.get('nodesEmpty')!.textContent).toContain('暂无节点数据');
  });
});

describe('P0-B1/B2：搜索 / 筛选 / 排序后重算窗口', () => {
  it('搜索后只对结果集建窗口', () => {
    const nodes = Array.from({ length: 500 }, () => mkNode());
    const { sandbox, els, rowH } = makeSandbox(nodes);
    const sc = els.get('nodesScroll')!;
    sc.scrollTop = rowH * 300;
    els.get('nodeSearch')!.value = 'NODE-01';
    // P0-C1：输入本身不触发搜索，模拟防抖到期提交后才按结果集建窗口
    (sandbox.state as { nodeSearchCommitted: string }).nodeSearchCommitted = 'NODE-01';
    (sandbox.renderNodesVirtual as () => void)();
    expect(els.get('nodeListCount')!.textContent).toBe('显示 100 个节点');
    expect(rowCount(els.get('nodesTableBody')!.innerHTML)).toBeLessThanOrEqual(24);
  });

  it('状态筛选后窗口按筛选结果重算', () => {
    const nodes = Array.from({ length: 300 }, (_, i) => mkNode({ healthStatus: i % 10 === 0 ? 'dead' : 'alive' }));
    const { sandbox, els } = makeSandbox(nodes);
    els.get('nodeHealthFilter')!.value = 'dead';
    (sandbox.renderNodesVirtual as () => void)();
    expect(els.get('nodeListCount')!.textContent).toBe('显示 30 个节点');
    expect(rowCount(els.get('nodesTableBody')!.innerHTML)).toBe(24);
  });

  it('延迟排序后第一行是最大延迟，未探测/无延迟恒排末尾', () => {
    const nodes = Array.from({ length: 100 }, (_, i) => mkNode({ latency: i === 50 ? null : i }));
    const { sandbox, els } = makeSandbox(nodes);
    els.get('nodeSort')!.value = 'latency-desc';
    (sandbox.renderNodesVirtual as () => void)();
    const names = dataRowNames(els.get('nodesTableBody')!.innerHTML);
    expect(names[0]).toBe('NODE-0100'); // 延迟 99
    expect(names).not.toContain('NODE-0051'); // 无延迟节点在末尾窗口之外
  });

  it('默认排序保持锁定置顶语义', () => {
    const nodes = [
      mkNode({ latency: 5 }),
      mkNode({ latency: 10 }),
      mkNode({ latency: 900, locked: true, name: 'LOCKED' }),
    ];
    const { sandbox, els } = makeSandbox(nodes);
    (sandbox.renderNodesVirtual as () => void)();
    expect(dataRowNames(els.get('nodesTableBody')!.innerHTML)[0]).toBe('LOCKED');
  });
});

describe('P0-B1：行内操作以 fingerprint 定位', () => {
  it('五个行内按钮都带当前节点 fingerprint，不依赖 DOM 行号', () => {
    const node = mkNode({ fingerprint: '10.9.9.9:8443:vless', name: 'FP-NODE' });
    const { sandbox } = makeSandbox([node]);
    const html = (sandbox.nodeRowHTML as (n: unknown) => string)(node);
    expect(html).toContain(`toggleNodeLock('10.9.9.9:8443:vless'`);
    expect(html).toContain(`toggleNodeExcluded('10.9.9.9:8443:vless'`);
    expect(html).toContain(`probeSingleNode('10.9.9.9:8443:vless'`);
    expect(html).toContain(`copyNodeLink('10.9.9.9:8443:vless'`);
    expect(html).toContain(`showNodeHistory('10.9.9.9:8443:vless'`);
    // 窗口重建后仍按 fingerprint 查找，而不是按行位置
    expect(html).not.toContain('data-row-index');
  });
});

describe('P0-B2：固定行高、省略与 Tooltip', () => {
  it('CSS 与 JS 使用同一个固定行高 64px', () => {
    const { sandbox, rowH } = makeSandbox([]);
    expect(rowH).toBe(64);
    expect(vm.runInContext('NODE_VIRTUAL_ROW_H', sandbox)).toBe(64);
    expect(source).toMatch(/\.nd-table-card \{[^}]*--nd-row-h: 64px/);
    expect(source).toContain('#nodesTable.nd-table tbody tr:not(.nd-spacer) { height: var(--nd-row-h); }');
    const syncBlock = extractFunction('syncNodeScrollMetrics');
    expect(syncBlock).toContain("card.style.setProperty('--nd-row-h', NODE_ROW_H + 'px')");
    // 不再从 DOM 行反推行高（P0-B1 的测量逻辑必须移除）
    expect(syncBlock).not.toContain("querySelectorAll('tbody tr')");
    expect(syncBlock).not.toContain('dataset.rowH');
  });

  it('表格使用固定列宽布局，名称和地址有可省略的容器', () => {
    expect(source).toMatch(/#nodesTable\.nd-table \{[^}]*table-layout: fixed/);
    expect(source).toMatch(/#nodesTable\.nd-table \{[^}]*min-width: 1160px/);
    expect(source).toContain('<colgroup>');
    const nameRule = /\.nd-nm-name \{[^}]*\}/.exec(source)?.[0] || '';
    expect(nameRule).toContain('white-space: nowrap');
    expect(nameRule).toContain('overflow: hidden');
    expect(nameRule).toContain('text-overflow: ellipsis');
    const addrRule = /\.nd-addr-text \{[^}]*\}/.exec(source)?.[0] || '';
    expect(addrRule).toContain('white-space: nowrap');
    expect(addrRule).toContain('overflow: hidden');
    expect(addrRule).toContain('text-overflow: ellipsis');
  });

  it('名称 Tooltip 使用完整原始名称并转义，省略只发生在显示层', () => {
    const node = mkNode({ name: '🇭🇰 超长 "name" <x>', server: 'host.example', port: 8443 });
    const { sandbox } = makeSandbox([node]);
    const html = (sandbox.nodeRowHTML as (n: unknown) => string)(node);
    expect(html).toContain('class="nd-nm-name" title="🇭🇰 超长 &quot;name&quot; &lt;x&gt;"');
    // 显示层仍经过 escHtml，且没有改写节点原始数据
    expect(node.name).toBe('🇭🇰 超长 "name" <x>');
  });

  it('地址 Tooltip 使用完整 server:port，端口保留原有颜色结构', () => {
    const node = mkNode({ name: 'NODE', server: '2001:db8::1', port: 443 });
    const { sandbox } = makeSandbox([node]);
    const html = (sandbox.nodeRowHTML as (n: unknown) => string)(node);
    expect(html).toContain('class="nd-addr-text" title="2001:db8::1:443"');
    expect(html).toContain('<span class="nd-port">:443</span>');
    expect(node.server).toBe('2001:db8::1');
  });

  it('空名称/空地址不生成无意义 Tooltip', () => {
    const node = mkNode({ name: '', server: '', port: null });
    const { sandbox } = makeSandbox([node]);
    const html = (sandbox.nodeRowHTML as (n: unknown) => string)(node);
    expect(html).toContain('class="nd-nm-name">');
    expect(html).toContain('class="nd-addr-text">');
    expect(html).not.toContain('class="nd-nm-name" title=');
    expect(html).not.toContain('class="nd-addr-text" title=');
  });

  it('Tooltip 使用原生 title 属性，不额外创建布局元素或第三方依赖', () => {
    const node = mkNode({ name: 'NODE-TIP', server: '10.0.0.1', port: 443 });
    const { sandbox } = makeSandbox([node]);
    const html = (sandbox.nodeRowHTML as (n: unknown) => string)(node);
    expect(html).toContain('title="NODE-TIP"');
    expect(html).toContain('title="10.0.0.1:443"');
    expect(html.toLowerCase()).not.toContain('tooltip');
    expect(html).not.toContain('data-tip');
  });

  it('spacer 规则不参与数据行高度与 hover', () => {
    expect(source).toContain('#nodesTable.nd-table tbody tr.nd-spacer td { padding: 0; border: 0; }');
    expect(source).toContain('#nodesTable.nd-table tbody tr.nd-spacer:hover { background: transparent; opacity: 1; }');
    expect(source).toContain('#nodesTable .nd-badges { flex-wrap: nowrap; overflow-x: auto; overflow-y: hidden; scrollbar-width: none; }');
    expect(source).toContain("const statusTitleAttr = ' title=\"' + escHtml(statusTitle) + '\"';");
    expect(source).toContain('<div class="nd-badges"${statusTitleAttr}>');
  });

  it('状态徽标单行显示，并附带完整状态 Tooltip', () => {
    const node = mkNode({ statusMachine: 'suspect' });
    const { sandbox } = makeSandbox([node]);
    const html = (sandbox.nodeRowHTML as (n: unknown) => string)(node);
    expect(html).toContain('class="nd-badges" title="存活 · 观察中"');
  });

  it('64px 行高下 5000 行理论总高度与 spacer 加窗口行严格相等', () => {
    const { sandbox, rowH } = makeSandbox([]);
    const win = (sandbox.computeNodeWindow as (t: number, s: number, h: number, v: number, b: number) => Record<string, number>)(5000, 0, rowH, 12, 6);
    expect(win.totalHeight).toBe(320000);
    expect(win.top + (win.end - win.start) * rowH + win.bottom).toBe(win.totalHeight);
  });
});

describe('P0-B1：渲染调度与 full 回退', () => {
  it('同一帧内多次滚动只调度一次窗口渲染', () => {
    const nodes = Array.from({ length: 500 }, () => mkNode());
    const { sandbox, els, rafQueue, rowH } = makeSandbox(nodes);
    (sandbox.renderNodesVirtual as () => void)();
    let renders = 0;
    sandbox.renderNodeWindow = () => { renders++; };
    (sandbox.scheduleNodeWindowRender as () => void)();
    (sandbox.scheduleNodeWindowRender as () => void)();
    (sandbox.scheduleNodeWindowRender as () => void)();
    expect(rafQueue.length).toBe(1);
    rafQueue.shift()!();
    expect(renders).toBe(1);
    expect(rafQueue.length).toBe(0);
    els.get('nodesScroll')!.scrollTop = rowH * 100;
    (sandbox.scheduleNodeWindowRender as () => void)();
    expect(rafQueue.length).toBe(1);
  });

  it('滚动事件使用 requestAnimationFrame 调度窗口重算', () => {
    const start = source.indexOf('function bindNodeScrollbar()');
    const block = source.slice(start, source.indexOf('// 把滚动容器的 scrollTop', start));
    expect(block).toContain('scheduleNodeWindowRender()');
  });

  it('内部 full 回退恢复全量渲染；virtual 模式回到窗口渲染，且不做持久化', () => {
    const nodes = Array.from({ length: 500 }, () => mkNode());
    const { sandbox, els, stored } = makeSandbox(nodes);
    expect(vm.runInContext('NODE_RENDER_MODE', sandbox)).toBe('virtual');
    (sandbox.setNodeRenderMode as (m: string) => void)('full');
    expect(stored['sub-aggregation-node-render-mode']).toBeUndefined();
    let tbody = els.get('nodesTableBody')!;
    expect(rowCount(tbody.innerHTML)).toBe(500);
    expect(spacerHeights(tbody.innerHTML)).toEqual([]);

    (sandbox.setNodeRenderMode as (m: string) => void)('virtual');
    expect(stored['sub-aggregation-node-render-mode']).toBeUndefined();
    tbody = els.get('nodesTableBody')!;
    expect(rowCount(tbody.innerHTML)).toBe(24);
    expect(spacerHeights(tbody.innerHTML).length).toBe(1);
  });

  it('renderNodes 根据 NODE_RENDER_MODE 分派', () => {
    const nodes = Array.from({ length: 100 }, () => mkNode());
    const { sandbox, els } = makeSandbox(nodes);
    (sandbox.setNodeRenderMode as (m: string) => void)('full');
    expect(rowCount(els.get('nodesTableBody')!.innerHTML)).toBe(100);
    (sandbox.setNodeRenderMode as (m: string) => void)('virtual');
    expect(rowCount(els.get('nodesTableBody')!.innerHTML)).toBe(24);
  });
});
