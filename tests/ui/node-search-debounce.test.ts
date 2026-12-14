/**
 * P0-C1：节点搜索 250ms 防抖、提交值分离、IME 组合与并发调度测试。
 *
 * 直接执行 public/index.html 中的真实函数（抽出 P0-C1 搜索块与虚拟滚动块），
 * 在 vm 沙箱里用可控假计时器触发 input / composition 事件，验证实际行为：
 * 提交值、渲染次数、窗口内容，而不是只检查源码常量。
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

// 常量块以注释开头，抽取时去掉注释行，避免注释吞掉下一个成员
function extractVirtualBlock(): string {
  const body = sourceLines.slice(VIRTUAL_START, VIRTUAL_END);
  return ['// virtual block', ...body.slice(2)].join('\n');
}

function extractSearchBlock(): string {
  const body = sourceLines.slice(SEARCH_START, SEARCH_END);
  return ['// search block', ...body.slice(2).filter((l) => !l.startsWith('// '))].join('\n');
}

function extractSearchSource(): string {
  return sourceLines.slice(SEARCH_START, SEARCH_END).join('\n');
}

// composition 监听嵌在 IIFE 中，抽取后按原作用域执行
function extractSearchHandlers(): string {
  const startLine = sourceLines.findIndex((l) => l.trim().startsWith('(function bindNodeSearchEvents()'));
  const endLine = sourceLines.findIndex((l) => l.includes("addEventListener('compositionend', onNodeSearchCompositionEnd)"));
  if (startLine < 0 || endLine < 0) throw new Error('search composition handlers not found');
  return sourceLines.slice(startLine + 1, endLine + 1).join('\n');
}

const SEARCH_HANDLERS = extractSearchHandlers();

let seq = 0;
let counter = 0;
beforeEach(() => { seq = 0; counter = 0; });

function mkNode(over: Record<string, unknown> = {}): Record<string, unknown> {
  seq++;
  counter++;
  return {
    fingerprint: `fp-${seq}`,
    name: `NODE-${String(counter).padStart(3, '0')}`,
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

type Timer = { id: number; fn: () => void; delay: number };

function makeHarness(nodes: Array<Record<string, unknown>>) {
  const timers = new Map<number, Timer>();
  let timerId = 0;
  let created = 0;
  const elements = new Map<string, Record<string, unknown>>();
  const el = (id: string) => {
    let e = elements.get(id);
    if (!e) {
      e = {
        id,
        value: '',
        textContent: '',
        innerHTML: '',
        display: '',
        hidden: false,
        scrollTop: 0,
        scrollHeight: 0,
        clientHeight: 600,
        style: { setProperty: () => {}, display: '' },
        classList: { add: () => {}, remove: () => {}, toggle: () => {}, contains: () => false },
        dataset: {},
        addEventListener: () => {},
        querySelector: () => null,
        querySelectorAll: () => [],
        getAttribute: () => null,
        setAttribute: () => {},
      } as Record<string, unknown>;
      elements.set(id, e);
    }
    return e;
  };
  const card = el('card');
  const stats = { renders: 0, compute: 0, scrollToTop: 0, saves: 0 };
  const sandbox: Record<string, unknown> = {
    NODE_VISIBLE_ROWS: 12,
    setTimeout: (fn: () => void, delay: number) => {
      timerId++;
      created++;
      if (timerId > 2000) throw new Error('virtual timer budget exceeded');
      timers.set(timerId, { id: timerId, fn, delay });
      return timerId;
    },
    clearTimeout: (id: number) => { timers.delete(id); },
    Date: { now: () => 1_000_000 },
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {}, clear: () => {} },
    state: {
      nodes,
      nodeHealth: {},
      nodeView: {},
      nodeDirty: false,
      nodeLatencySort: null,
      currentPage: 'nodes',
      nodeSearchCommitted: '',
    },
    document: {
      getElementById: (id: string) => el(id),
      querySelector: (sel: string) => (sel === '.nd-table-card' ? card : null),
      querySelectorAll: () => [],
    },
    saveListPrefs: () => { stats.saves++; },
    scrollNodesToTop: () => { stats.scrollToTop++; },
    applyNodeStats: () => {},
    updateSidebarBadges: () => {},
    applyNodeTipPref: () => {},
    syncSeg: () => {},
    bindNodeScrollbar: () => {},
    syncNodeScrollMetrics: () => {},
    syncNodeScrollbar: () => {},
    requestAnimationFrame: (fn: () => void) => { fn(); return 1; },
    escHtml: (v: unknown) => String(v)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;'),
    protocolTagClass: () => '',
    displayProtocol: (n: Record<string, unknown>) => String(n.protocol || ''),
    latencyCell: (n: Record<string, unknown>) => `<span>${n.latency ?? '未探测'}</span>`,
    nodeFlagOf: (n: Record<string, unknown>) => ({ flag: '', label: String(n.name || '') }),
    ND_ICON_UP: '', ND_ICON_DOWN: '', ND_ICON_LOCK: '', ND_ICON_UNLOCK: '',
    ND_ICON_LOGOUT: '', ND_ICON_RESTORE: '', ND_ICON_BOLT: '', ND_ICON_COPY: '',
    ND_ICON_HIST: '', ND_ICON_SHIELD: '', ND_ICON_LOCK_SM: '', ND_ICON_LOGOUT_SM: '',
  };
  vm.createContext(sandbox);
  const pieces: Array<[string, string]> = [
    ['nodeLatency', extractFunction('nodeLatency')],
    ['nodeSortRank', extractFunction('nodeSortRank')],
    ['defaultNodeOrder', extractFunction('defaultNodeOrder')],
    ['nodeRowHTML', extractFunction('nodeRowHTML')],
    ['emptyNodeView', extractFunction('emptyNodeView')],
    ['computeNodeView', extractFunction('computeNodeView')],
    ['syncNodeStats', extractFunction('syncNodeStats')],
    ['virtual', extractVirtualBlock()],
    ['search', extractSearchBlock()],
    ['onNodeSearchInput', extractFunction('onNodeSearchInput')],
    ['runNodeSearch', extractFunction('runNodeSearch')],
    ['filterNodes', extractFunction('filterNodes')],
    ['sortNodes', extractFunction('sortNodes')],
    ['setNodeFilter', extractFunction('setNodeFilter')],
    ['onNodeSearchCompositionStart', extractFunction('onNodeSearchCompositionStart')],
    ['onNodeSearchCompositionEnd', extractFunction('onNodeSearchCompositionEnd')],
    ['vars', 'var handlers = {};'],
  ];
  for (const [name, code] of pieces) {
    try {
      vm.runInContext(code, sandbox);
    } catch (e) {
      throw new Error(`sandbox piece ${name} failed: ${(e as Error).message}`);
    }
  }

  // 注册事件：复用真实的 composition 监听块，但只针对搜索框
  const searchInput = el('nodeSearch') as Record<string, unknown>;
  searchInput.addEventListener = (type: string, fn: (e?: unknown) => void) => {
    (sandbox.handlers as Record<string, (e?: unknown) => void>)[type] = fn;
  };
  vm.runInContext(`(function () {\n${SEARCH_HANDLERS}\n})();`, sandbox);
  const handlers = sandbox.handlers as Record<string, (e?: unknown) => void>;
  if (!handlers.input || !handlers.compositionstart || !handlers.compositionend) {
    throw new Error('event listeners missing');
  }

  // 统计真实渲染链：renderNodes() → computeNodeView() → 窗口渲染
  const origCompute = sandbox.computeNodeView as () => { view: unknown[] };
  const origRender = sandbox.renderNodes as () => void;
  sandbox.computeNodeView = () => { stats.compute++; return origCompute(); };
  sandbox.renderNodes = () => { stats.renders++; return origRender(); };

  const fire = (type: string, data?: string) => {
    const fn = handlers[type];
    if (!fn) throw new Error(`no ${type} listener registered`);
    fn({ type, data, isComposing: type === 'compositionstart', target: el('nodeSearch') });
  };
  const type = (value: string) => {
    (el('nodeSearch') as Record<string, unknown>).value = value;
    fire('input');
  };
  const typeRaw = (value: string) => {
    (el('nodeSearch') as Record<string, unknown>).value = value;
    (sandbox.onNodeSearchInput as () => void)();
  };
  // 同步执行所有排队计时器，直到队列为空（搜索链路本身同步）
  const flush = () => {
    const seen = new Set<number>();
    let steps = 0;
    while (timers.size) {
      if (++steps > 2000) throw new Error('flush budget exceeded');
      const t = [...timers.values()].sort((a, b) => a.id - b.id)[0];
      timers.delete(t.id);
      if (seen.has(t.id)) continue;
      seen.add(t.id);
      t.fn();
    }
  };
  return {
    sandbox, el, stats, type, typeRaw, fire, flush,
    pendingCount: () => timers.size,
    delays: () => [...timers.values()].map((t) => t.delay),
    timerCreated: () => created,
    debounceMs: () => vm.runInContext('NODE_SEARCH_DEBOUNCE_MS', sandbox) as number,
    committed: () => (sandbox.state as { nodeSearchCommitted: string }).nodeSearchCommitted,
    count: () => (sandbox.state as { nodeView: { items: unknown[] } }).nodeView.items.length,
    first: () => ((sandbox.state as { nodeView: { items: Array<{ name: string }> } }).nodeView.items[0] || {}).name,
    render: () => (sandbox.renderNodes as () => void)(),
    inputValue: () => (el('nodeSearch') as { value: string }).value,
    setFilter: (v: string) => { (el('nodeHealthFilter') as Record<string, unknown>).value = v; },
    setProtocol: (v: string) => { (el('nodeProtocolFilter') as Record<string, unknown>).value = v; },
    setSort: (v: string) => { (el('nodeSort') as Record<string, unknown>).value = v; },
    setPage: (p: string) => { (sandbox.state as { currentPage: string }).currentPage = p; },
    rowCount: () => {
      const html = (el('nodesTableBody') as { innerHTML: string }).innerHTML;
      return (html.match(/class="nd-nm-name"/g) || []).length;
    },
    listCount: () => (el('nodeListCount') as { textContent: string }).textContent,
  };
}

describe('P0-C1：防抖时间与输入即时性', () => {
  it('debounce 为 250ms', () => {
    const h = makeHarness([mkNode()]);
    h.type('a');
    expect(h.delays()).toEqual([250]);
    expect(h.debounceMs()).toBe(250);
  });

  it('输入框内容即时更新，但 250ms 内不提交、不渲染', () => {
    const h = makeHarness([mkNode(), mkNode({ name: 'ALPHA' })]);
    h.type('ALPHA');
    expect(h.inputValue()).toBe('ALPHA');
    expect(h.committed()).toBe('');
    expect(h.stats.renders).toBe(0);
    expect(h.stats.compute).toBe(0);
    expect(h.pendingCount()).toBe(1);
  });

  it('250ms 到期只执行一次搜索', () => {
    const h = makeHarness([mkNode({ name: 'ALPHA' }), mkNode({ name: 'BETA' })]);
    h.type('ALPHA');
    h.flush();
    expect(h.committed()).toBe('ALPHA');
    expect(h.stats.renders).toBe(1);
    expect(h.stats.scrollToTop).toBe(1);
    expect(h.stats.saves).toBe(1);
    expect(h.pendingCount()).toBe(0);
  });

  it('连续输入重置计时器，只保留最后一次', () => {
    const h = makeHarness([mkNode()]);
    h.type('a');
    const first = h.timerCreated();
    h.type('ab');
    h.type('abc');
    expect(h.timerCreated()).toBe(first + 2);
    expect(h.pendingCount()).toBe(1);
    expect(h.delays()).toEqual([250]);
    h.flush();
    expect(h.committed()).toBe('abc');
    expect(h.stats.renders).toBe(1);
  });

  it('快速输入 A、AB、ABC 最终只应用 ABC', () => {
    const nodes = [mkNode({ name: 'ABC-1' }), mkNode({ name: 'XYZ-2' }), mkNode({ name: 'A-3' })];
    const h = makeHarness(nodes);
    h.type('A'); h.type('AB'); h.type('ABC');
    h.render();
    expect(h.committed()).toBe('');
    h.flush();
    expect(h.count()).toBe(1);
    expect(h.first()).toBe('ABC-1');
    expect(h.inputValue()).toBe('ABC');
  });
});

describe('P0-C1：清空搜索', () => {
  it('清空后按空条件恢复全部节点', () => {
    const nodes = [mkNode({ name: 'ALPHA' }), mkNode({ name: 'BETA' }), mkNode({ name: 'GAMMA' })];
    const h = makeHarness(nodes);
    h.type('ALPHA');
    h.flush();
    expect(h.count()).toBe(1);
    h.type('');
    h.flush();
    expect(h.committed()).toBe('');
    expect(h.count()).toBe(3);
  });

  it('连续输入后立即清空，旧 timer 不会把旧关键词写回', () => {
    const h = makeHarness([mkNode(), mkNode({ name: 'XYZ' })]);
    h.type('X');
    h.type('XY');
    expect(h.pendingCount()).toBe(1);
    h.flush();
    const afterFirst = h.stats.renders;
    h.type('');
    expect(h.pendingCount()).toBe(1);
    h.flush();
    expect(h.committed()).toBe('');
    expect(h.stats.renders).toBe(afterFirst + 1);
  });

  it('清空后视图与输入框一致', () => {
    const h = makeHarness([mkNode(), mkNode({ name: 'XYZ' })]);
    h.type('X');
    h.type('XY');
    h.type('');
    h.flush();
    h.render();
    expect(h.count()).toBe(2);
    expect(h.inputValue()).toBe('');
  });

  it('commitNodeSearch 会取消旧 timer 并立即提交', () => {
    const h = makeHarness([mkNode({ name: 'ALPHA' }), mkNode()]);
    h.type('ALPHA');
    (h.sandbox.commitNodeSearch as () => void)();
    expect(h.pendingCount()).toBe(0);
    expect(h.committed()).toBe('ALPHA');
  });

  it('已提交值未变化时不重复渲染', () => {
    const h = makeHarness([mkNode()]);
    h.type('a');
    h.flush();
    h.type('a');
    h.flush();
    expect(h.stats.renders).toBe(1);
  });
});

describe('P0-C1：搜索与筛选 / 排序并发', () => {
  it('输入后立即切换协议筛选：提交最新关键词后按新筛选渲染', () => {
    const nodes = [mkNode({ name: 'ALPHA', protocol: 'vmess' }), mkNode({ name: 'ALPHA', protocol: 'vless' }), mkNode({ name: 'BETA', protocol: 'vmess' })];
    const h = makeHarness(nodes);
    h.type('ALPHA');
    h.setProtocol('vmess');
    (h.sandbox.commitNodeSearch as () => void)();
    (h.sandbox.filterNodes as () => void)();
    expect(h.committed()).toBe('ALPHA');
    expect(h.count()).toBe(1);
    expect(h.pendingCount()).toBe(0);
  });

  it('输入后立即切换状态筛选：旧 timer 不再重复触发', () => {
    const nodes = [mkNode({ name: 'ALPHA', healthStatus: 'alive' }), mkNode({ name: 'ALPHA', healthStatus: 'dead' })];
    const h = makeHarness(nodes);
    h.type('ALPHA');
    (h.sandbox.commitNodeSearch as () => void)();
    h.setFilter('dead');
    (h.sandbox.filterNodes as () => void)();
    expect(h.count()).toBe(1);
    expect(h.pendingCount()).toBe(0);
  });

  it('输入后立即排序：仍按最新关键词排序', () => {
    const nodes = [mkNode({ name: 'ALPHA-1', latency: 300 }), mkNode({ name: 'ALPHA-2', latency: 100 }), mkNode({ name: 'OTHER', latency: 1 })];
    const h = makeHarness(nodes);
    h.type('ALPHA');
    (h.sandbox.commitNodeSearch as () => void)();
    h.setSort('latency-asc');
    (h.sandbox.sortNodes as () => void)();
    expect(h.committed()).toBe('ALPHA');
    expect(h.count()).toBe(2);
    expect(h.first()).toBe('ALPHA-2');
  });

  it('timer 等待期间节点数据重新加载：到期后按新数据 + 最新关键词渲染', () => {
    const h = makeHarness([mkNode({ name: 'OLD' })]);
    h.type('NEW');
    (h.sandbox.state as { nodes: unknown[] }).nodes = [mkNode({ name: 'NEW-1' }), mkNode({ name: 'NEW-2' }), mkNode({ name: 'OLD-3' })];
    const before = h.stats.renders;
    h.flush();
    expect(h.committed()).toBe('NEW');
    expect(h.count()).toBe(2);
    expect(h.stats.renders).toBe(before + 1);
  });

  it('timer 等待期间切换 virtual/full：搜索值不受影响', () => {
    const h = makeHarness([mkNode({ name: 'ABC' }), mkNode({ name: 'XYZ' })]);
    h.type('ABC');
    h.flush();
    expect(h.committed()).toBe('ABC');
    expect(h.count()).toBe(1);
    (h.sandbox.setNodeRenderMode as (m: string) => void)('full');
    expect(h.count()).toBe(1);
    (h.sandbox.setNodeRenderMode as (m: string) => void)('virtual');
    h.render();
    expect(h.count()).toBe(1);
  });

  it('离开节点页时只更新提交值，不渲染隐藏页面', () => {
    const h = makeHarness([mkNode({ name: 'ABC' })]);
    h.setPage('dashboard');
    h.type('ABC');
    const before = h.stats.renders;
    h.flush();
    expect(h.committed()).toBe('ABC');
    expect(h.stats.renders).toBe(before);
    expect((h.sandbox.state as { nodeDirty: boolean }).nodeDirty).toBe(true);
  });
});

describe('P0-C1：结果集变化与渲染次数', () => {
  it('结果从大量缩减到少量：窗口索引不越界', () => {
    const nodes = Array.from({ length: 5000 }, (_, i) => mkNode({ name: i === 0 ? 'UNIQUE-HIT' : `N-${i}` }));
    const h = makeHarness(nodes);
    h.render();
    (h.el('nodesScroll') as Record<string, unknown>).scrollTop = 64 * 4000;
    h.type('UNIQUE-HIT');
    h.flush();
    expect(h.count()).toBe(1);
    expect(h.rowCount()).toBe(1);
  });

  it('结果从少量恢复为全部：统计与窗口回到完整列表', () => {
    const nodes = Array.from({ length: 500 }, () => mkNode());
    const h = makeHarness(nodes);
    h.type('NODE-0');
    h.flush();
    expect(h.count()).toBe(99);
    h.type('');
    h.flush();
    expect(h.count()).toBe(500);
    expect(h.listCount()).toBe('显示 500 个节点');
    expect(h.rowCount()).toBe(24);
  });

  it('一次输入只计算一次视图、渲染一次', () => {
    const h = makeHarness(Array.from({ length: 2000 }, () => mkNode()));
    h.type('NODE-1');
    expect(h.stats.compute).toBe(0);
    h.flush();
    expect(h.stats.compute).toBe(1);
    expect(h.stats.renders).toBe(1);
    expect(h.rowCount()).toBe(24);
  });

  it('连续 10 次输入期间不执行任何搜索渲染，到期只渲染一次', () => {
    const h = makeHarness(Array.from({ length: 5000 }, () => mkNode()));
    for (const v of ['1', '12', '123', '1234', '12345', '123456', '1234567', '12345678', '123456789', '1234567890']) {
      h.type(v);
    }
    expect(h.stats.renders).toBe(0);
    expect(h.stats.compute).toBe(0);
    expect(h.committed()).toBe('');
    h.flush();
    expect(h.committed()).toBe('1234567890');
    expect(h.stats.renders).toBe(1);
    expect(h.stats.compute).toBe(1);
  });

  it('旧任务不能覆盖新提交结果', () => {
    const h = makeHarness([mkNode({ name: 'ALPHA' }), mkNode({ name: 'BETA' })]);
    h.type('ALPHA');
    h.type('BETA');
    h.flush();
    expect(h.committed()).toBe('BETA');
    // 旧计时器迟到执行时读取当前输入，只提交 BETA
    (h.sandbox.runNodeSearch as () => void)();
    expect(h.committed()).toBe('BETA');
    expect(h.count()).toBe(1);
    expect(h.first()).toBe('BETA');
  });
});

describe('P0-C1：中文输入法组合', () => {
  it('compositionstart 期间不提交半成品拼音', () => {
    const h = makeHarness([mkNode({ name: '香港' }), mkNode({ name: '日本' })]);
    h.fire('compositionstart');
    h.typeRaw('xiang');
    h.typeRaw('xianggang');
    expect(h.pendingCount()).toBe(0);
    expect(h.committed()).toBe('');
    expect(h.stats.renders).toBe(0);
  });

  it('compositionstart 会取消已存在的计时器', () => {
    const h = makeHarness([mkNode()]);
    h.type('a');
    expect(h.pendingCount()).toBe(1);
    h.fire('compositionstart');
    expect(h.pendingCount()).toBe(0);
  });

  it('compositionend 使用最终候选词并开始 250ms 防抖', () => {
    const h = makeHarness([mkNode({ name: '香港' }), mkNode({ name: '日本' })]);
    h.fire('compositionstart');
    h.typeRaw('xianggang');
    h.fire('compositionend', '香港');
    expect(h.inputValue()).toBe('香港');
    expect(h.pendingCount()).toBe(1);
    expect(h.delays()).toEqual([250]);
    expect(h.committed()).toBe('');
    h.flush();
    expect(h.committed()).toBe('香港');
    expect(h.count()).toBe(1);
    expect(h.first()).toBe('香港');
    expect(h.stats.renders).toBe(1);
  });

  it('组合结束后再次输入普通英文正常防抖', () => {
    const h = makeHarness([mkNode({ name: 'HK-1' })]);
    h.fire('compositionstart');
    h.fire('compositionend', '');
    h.type('HK');
    expect(h.pendingCount()).toBe(1);
    h.flush();
    expect(h.committed()).toBe('HK');
    expect(h.count()).toBe(1);
  });
});

describe('P0-C1：偏好与页面缓存兼容', () => {
  it('持久化写入的是已提交关键词，而不是输入框半成品', () => {
    const saveBlock = extractFunction('saveListPrefs');
    expect(saveBlock).toContain('nodeSearch: state.nodeSearchCommitted');
    expect(saveBlock).not.toContain("getElementById('nodeSearch')");
  });

  it('恢复偏好时直接写入提交值，不额外触发搜索', () => {
    const loadBlock = extractFunction('loadListPrefs');
    expect(loadBlock).toContain('setNodeSearchCommitted(prefs.nodeSearch)');
  });

  it('computeNodeView 只读取已提交搜索值', () => {
    const fn = extractFunction('computeNodeView');
    expect(fn).toContain('state.nodeSearchCommitted');
    expect(fn).not.toContain("getElementById('nodeSearch')");
  });

  it('搜索链路不新增任何 API 请求', () => {
    const block = extractSearchBlock();
    expect(block).not.toContain('api(');
    expect(block).not.toContain('fetch(');
    expect(extractSearchSource()).not.toContain('api(');
  });
});
