import { firstUsable } from '../services/hedge';

const after = <T>(ms: number, v: T) => () => new Promise<T>((r) => setTimeout(() => r(v), ms));
const fail = (m: string) => async (): Promise<string> => { throw new Error(m); };
const ok = (v: string) => v !== '';

describe('firstUsable', () => {
  it('does not start the second when the first is quick', async () => {
    const second = jest.fn(after(1, 'b'));
    expect(await firstUsable(after(5, 'a'), second, ok, 50)).toBe('a');
    await new Promise((r) => setTimeout(r, 70));
    expect(second).not.toHaveBeenCalled();
  });
  it('uses the second when the first stalls', async () => {
    expect(await firstUsable(after(300, 'a'), after(5, 'b'), ok, 20)).toBe('b');
  });
  it('uses the second when the first fails or finds nothing', async () => {
    expect(await firstUsable(fail('x'), after(5, 'b'), ok, 1000)).toBe('b');
    expect(await firstUsable(after(1, ''), after(5, 'b'), ok, 1000)).toBe('b');
  });
  it('reports nothing found, not an error, when one finished empty', async () => {
    expect(await firstUsable(after(1, ''), fail('aborted'), ok, 1000)).toBe('');
  });
  it('fails only when both fail', async () => {
    await expect(firstUsable(fail('x'), fail('y'), ok, 1000)).rejects.toThrow('y');
  });
});
