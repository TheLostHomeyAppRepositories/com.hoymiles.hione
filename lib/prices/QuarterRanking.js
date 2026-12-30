'use strict';

/**
 * The cheapest quarters before a deadline, for a car charger or anything else
 * that only needs a number of cheap quarters. Remembers what it answered, so
 * the choice holds as time passes and across a restart.
 */

class QuarterRanking {

  /**
   * @param {{read: function(): object, write: function(object): *}|null} store
   *   Where the rankings survive a restart.
   * @param {function(string)} error
   */
  constructor(store, error) {
    this._store = store || null;
    this.error = error;
    this._rankings = null;
  }

  /**
   * The `count` cheapest of `quarters` from now until `until` (ms), as a set of
   * quarter start times. The running quarter takes part; of two quarters at
   * the same price the earlier one wins. Quarters without a price yet (tomorrow
   * before it is published) are left out rather than refused: fewer known
   * quarters than `count` simply makes every known one a winner.
   *
   * The answer is fixed per (count, until) the first time it is asked for, and
   * kept in the store so a restart does not change it. Ranking again from a
   * later "now" would keep re-filling the count as chosen quarters pass - a
   * charger told "the 12 cheapest" would get 12 plus every quarter that slid
   * into the ranking behind them. It is only ranked again when prices for more
   * of the window come in (tomorrow published), the one thing that can make a
   * better choice possible.
   *
   * Returns { chosen: Set, known: number }; known is 0 when no quarter in the
   * window has a price.
   */
  choose(quarters, count, until, now) {
    const window = quarters.filter((row) => row.from < until);
    const covered = Math.min(until, window.length ? window[window.length - 1].till : 0);
    const rankings = this._loadRankings();
    let changed = false;
    for (const key of Object.keys(rankings)) {
      if (!(rankings[key].until > now)) { delete rankings[key]; changed = true; }
    }
    const key = `${count}|${until}`;
    let ranking = rankings[key];
    if (!ranking || covered > ranking.covered) {
      ranking = { until, covered, known: window.length, chosen: [...QuarterRanking.cheapest(window, count)] };
      rankings[key] = ranking;
      changed = true;
    }
    if (changed) this._saveRankings(rankings);
    return { chosen: new Set(ranking.chosen), known: ranking.known };
  }

  /** The start times of the `count` cheapest slots, the earlier one first among equals. */
  static cheapest(slots, count) {
    const sorted = [...slots].sort((a, b) => a.price - b.price || a.from - b.from);
    return new Set(sorted.slice(0, Math.max(0, count)).map((row) => row.from));
  }

  _loadRankings() {
    if (!this._rankings) {
      let saved = null;
      try {
        saved = this._store ? this._store.read() : null;
      } catch (err) {
        saved = null;
      }
      this._rankings = saved && typeof saved === 'object' ? { ...saved } : {};
    }
    return this._rankings;
  }

  _saveRankings(rankings) {
    if (!this._store) return;
    try {
      Promise.resolve(this._store.write(rankings))
        .catch((err) => this.error('Could not store the quarter rankings: ' + err.message));
    } catch (err) {
      this.error('Could not store the quarter rankings: ' + err.message);
    }
  }

}

module.exports = QuarterRanking;
