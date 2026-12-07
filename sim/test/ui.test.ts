import { describe, expect, it } from 'vitest';
import { callArrowPosition } from '../src/ui/callMarkers';
import { targetComparison } from '../src/ui/responseChart';

describe('call arrow placement', () => {
  it('keeps the full arrow inside the map at every edge', () => {
    const width = 320;
    const height = 240;
    const points = [
      { x: -100, y: 120, ahead: true },
      { x: 500, y: 120, ahead: true },
      { x: 160, y: -100, ahead: true },
      { x: 160, y: 400, ahead: true },
    ];

    for (const point of points) {
      const arrow = callArrowPosition(point, width, height);
      expect(arrow).not.toBeNull();
      expect(arrow!.x - 15).toBeGreaterThanOrEqual(0);
      expect(arrow!.x + 15).toBeLessThanOrEqual(width);
      expect(arrow!.y - 15).toBeGreaterThanOrEqual(0);
      expect(arrow!.y + 15).toBeLessThanOrEqual(height);
    }
  });

  it('keeps arrows inside a narrow map and hides them if the map cannot contain one', () => {
    const arrow = callArrowPosition({ x: -50, y: 20, ahead: true }, 50, 40);
    expect(arrow).not.toBeNull();
    expect(arrow!.x - 15).toBeGreaterThanOrEqual(0);
    expect(arrow!.x + 15).toBeLessThanOrEqual(50);
    expect(arrow!.y - 15).toBeGreaterThanOrEqual(0);
    expect(arrow!.y + 15).toBeLessThanOrEqual(40);
    expect(callArrowPosition({ x: -50, y: 20, ahead: true }, 29, 100)).toBeNull();
  });

  it('points behind-camera calls in the mirrored screen direction', () => {
    const arrow = callArrowPosition({ x: 0, y: 120, ahead: false }, 320, 240);
    expect(arrow?.x).toBeGreaterThan(160);
  });
});

describe('response target feedback', () => {
  it('reports the seconds under or over the target', () => {
    expect(targetComparison(240, 300)).toBe('60 s under target');
    expect(targetComparison(360, 300)).toBe('60 s over target');
    expect(targetComparison(300, 300)).toBe('0 s under target');
  });
});
