import { describe, it, expect } from 'vitest';
import { createActiveCounter } from './activeCounter';

describe('createActiveCounter', () => {
  it('marks an id active between enter and leave', () => {
    const counter = createActiveCounter();
    expect(counter.has('a')).toBe(false);
    counter.enter('a');
    expect(counter.has('a')).toBe(true);
    counter.leave('a');
    expect(counter.has('a')).toBe(false);
  });

  it('keeps an id active until every overlapping piece of work has left', () => {
    const counter = createActiveCounter();
    counter.enter('a');
    counter.enter('a');
    counter.leave('a');
    expect(counter.has('a')).toBe(true);
    counter.leave('a');
    expect(counter.has('a')).toBe(false);
  });

  it('ignores a leave with no matching enter', () => {
    const counter = createActiveCounter();
    counter.leave('a');
    counter.enter('a');
    expect(counter.has('a')).toBe(true);
  });

  it('tracks ids separately', () => {
    const counter = createActiveCounter();
    counter.enter('a');
    expect(counter.has('b')).toBe(false);
  });
});
