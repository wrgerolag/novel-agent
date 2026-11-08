import { describe, expect, it } from 'vitest';
import {
  formatOutlineField,
  formatOutlinePeople,
  formatOutlinePlainText,
} from './outline-field-text';

describe('formatOutlineField', () => {
  it('对象数组取姓名与角色，不再出现 [object Object]', () => {
    const value = [
      { name: '林渊', role: '男主', description: '前世四十岁' },
      { name: '苏清歌', role: '女主', description: '高武天才' },
    ];
    const text = formatOutlineField(value);
    expect(text).toBe('林渊（男主）、苏清歌（女主）');
    expect(text).not.toContain('[object Object]');
  });

  it('无固定形状的对象按「键：值」拼接，不输出原始 JSON', () => {
    const text = formatOutlineField({ 女主: '高武世界强者', 男主: '唯一修仙者' });
    expect(text).toBe('女主：高武世界强者；男主：唯一修仙者');
    expect(text).not.toContain('{');
  });

  it('字符串数组保持顿号连接', () => {
    expect(formatOutlineField(['林晚', '周沉'])).toBe('林晚、周沉');
  });

  it('空值给「—」', () => {
    expect(formatOutlineField(null)).toBe('—');
    expect(formatOutlineField([])).toBe('—');
    expect(formatOutlineField({})).toBe('—');
    expect(formatOutlineField('   ')).toBe('—');
  });

  it('超长文本截断并加省略号', () => {
    const text = formatOutlineField('甲'.repeat(50), 10);
    expect(text).toBe(`${'甲'.repeat(10)}…`);
  });
});

describe('formatOutlinePlainText', () => {
  it('空值给空串，便于表单回填', () => {
    expect(formatOutlinePlainText(null)).toBe('');
    expect(formatOutlinePlainText(undefined)).toBe('');
  });

  it('结构化值落成可读文本', () => {
    expect(formatOutlinePlainText([{ name: '林渊', role: '男主' }])).toBe('林渊（男主）');
    expect(formatOutlinePlainText({ 女主: '强者' })).toBe('女主：强者');
  });
});

describe('formatOutlinePeople', () => {
  it('对象数组只取姓名，与保存时的顿号切分对称', () => {
    expect(formatOutlinePeople([{ name: '林渊', role: '男主' }, { name: '苏清歌' }])).toBe('林渊、苏清歌');
  });

  it('对象形态没有姓名可取，退回键名', () => {
    expect(formatOutlinePeople({ 女主: '强者', 男主: '修仙者' })).toBe('女主、男主');
  });

  it('字符串数组原样连接', () => {
    expect(formatOutlinePeople(['林晚', '周沉'])).toBe('林晚、周沉');
  });
});
