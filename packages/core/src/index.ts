/**
 * Pure domain layer: board rules and the deviation formulas. No I/O, no clock,
 * no network — every function here is a total function of its arguments so the
 * whole rule set can be tested without a market.
 */
export * from './board.ts';
export * from './deviation.ts';
