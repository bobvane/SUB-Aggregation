/**
 * P1-B：登录表单标准化（浏览器密码管理器兼容）UI 结构测试。
 *
 * 从 public/index.html 抽取登录卡片片段，在 vm 沙箱里只做结构与属性断言；
 * 原生浏览器行为（是否刷新、Enter 提交、密码管理器 UI）不在这里模拟。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it, expect } from 'vitest';

const source = readFileSync(resolve(process.cwd(), 'public/index.html'), 'utf8');

function loginFragment(): string {
  const start = source.indexOf('<form id="loginForm"');
  const end = source.indexOf('</form>', start);
  if (start < 0 || end < 0) throw new Error('login form not found');
  return source.slice(start, end + '</form>'.length);
}

const frag = loginFragment();
const attr = (tag: string, name: string): string | null => {
  const m = new RegExp(`${tag}[^>]*?${name}="([^"]*)"`).exec(frag);
  return m ? m[1] : null;
};
const tagOf = (id: string) => {
  const m = new RegExp(`<(input|button|form)[^>]*id="${id}"[^>]*>`).exec(frag);
  return m ? m[0] : null;
};

describe('P1-B：登录表单结构', () => {
  it('登录页存在唯一的 #loginForm', () => {
    expect(source.match(/<form id="loginForm"/g)?.length).toBe(1);
    expect(frag.startsWith('<form id="loginForm"')).toBe(true);
  });

  it('form 启用浏览器自动填充语义', () => {
    expect(attr('<form', 'autocomplete')).toBe('on');
    expect(attr('<form', 'class')).toBe('login-form');
  });

  it('用户名与密码输入框都属于 #loginForm', () => {
    const user = frag.indexOf('id="loginUsername"');
    const pwd = frag.indexOf('id="loginPassword"');
    const formStart = frag.indexOf('<form');
    const formEnd = frag.indexOf('</form>');
    for (const idx of [user, pwd]) {
      expect(idx).toBeGreaterThan(formStart);
      expect(idx).toBeLessThan(formEnd);
    }
  });

  it('用户名输入框属性正确', () => {
    const tag = tagOf('loginUsername') || '';
    expect(tag).toContain('type="text"');
    expect(tag).toContain('name="username"');
    expect(tag).toContain('autocomplete="username"');
  });

  it('密码输入框属性正确', () => {
    const tag = tagOf('loginPassword') || '';
    expect(tag).toContain('type="password"');
    expect(tag).toContain('name="password"');
    expect(tag).toContain('autocomplete="current-password"');
  });

  it('密码框不再有内联 Enter 提交（改由 form submit 统一处理）', () => {
    const pwdTag = tagOf('loginPassword') || '';
    expect(pwdTag).not.toContain('onkeydown');
  });

  it('登录按钮是 submit 且属于表单', () => {
    const btn = tagOf('loginSubmitBtn') || '';
    expect(btn).toContain('type="submit"');
    expect(frag.indexOf(btn)).toBeLessThan(frag.indexOf('</form>'));
    expect(btn).not.toContain('onclick');
  });

  it('密码显隐按钮保持 type=button，不会触发表单提交', () => {
    const eye = tagOf('pwdEye') || '';
    expect(eye).toContain('type="button"');
  });

  it('表单提交阻止默认跳转并只调用一次 submitLogin()', () => {
    const onsubmit = attr('<form', 'onsubmit') || '';
    expect(onsubmit).toContain('event.preventDefault()');
    expect(onsubmit.match(/submitLogin\(\)/g)?.length).toBe(1);
    expect(frag).not.toContain('onclick="submitLogin()"');
  });

  it('登录页近旁只有这一个 form，没有隐藏的欺骗性字段', () => {
    // 全文档中的 form 仅登录表单一个（设置页等无 form）
    const forms = [...source.matchAll(/<form\b[^>]*>/g)].map((m) => m[0]);
    expect(forms.length).toBe(1);
    expect(forms[0]).toContain('id="loginForm"');
    expect(frag.match(/<input\b/g)?.length).toBe(2);
    expect(frag).not.toMatch(/type="hidden"/);
    expect(frag).not.toMatch(/display\s*:\s*none/);
  });

  it('submitLogin / login 的 DOM 读取与失败保留行为未被改动', () => {
    expect(source).toContain("const username = document.getElementById('loginUsername').value.trim() || 'admin';");
    expect(source).toContain("const password = document.getElementById('loginPassword').value;");
    expect(source).toContain("if (!password) { toast('请输入密码', 'error'); return; }");
    expect(source).toContain("document.getElementById('loginPassword').value = '';");
    // 失败分支只提示，不清空输入：catch 里不应出现对密码框赋值的语句
    const catchBlock = source.slice(source.indexOf('} catch (e) {', source.indexOf('async function login()')));
    expect(catchBlock.slice(0, 300)).not.toContain('loginPassword');
  });

  it('防止重复提交的提交锁仍保留', () => {
    expect(source).toContain('if (btn && btn.disabled) return;');
    expect(source).toContain('btn.disabled = true;');
    expect(source).toContain('btn.disabled = false;');
  });

  it('密码显隐仍只改 type，不替换节点、不丢值', () => {
    const fn = source.slice(source.indexOf('function togglePwd()'), source.indexOf('async function submitLogin()'));
    expect(fn).toContain("const input = document.getElementById('loginPassword');");
    expect(fn).toContain("input.type = show ? 'text' : 'password';");
    expect(fn).not.toContain('.value =');
  });

  it('form 包裹不破坏现有登录卡片样式类', () => {
    expect(frag).toContain('class="login-field"');
    expect(frag).toContain('class="login-field login-field-pwd"');
    expect(frag).toContain('class="login-submit"');
    expect(source).toContain('.login-form { margin: 0; padding: 0; display: block; }');
  });
});
