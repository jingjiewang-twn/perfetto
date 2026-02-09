// Copyright (C) 2026 The Android Open Source Project
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//      http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import {Engine} from '../../../trace_processor/engine';
import {validateColumnName} from './chart_utils';
import {
  SQLHistogramLoader,
  HistogramLoaderConfig,
  HistogramLoaderResult,
} from './histogram_loader';
import {
  SQLBarChartLoader,
  BarChartLoaderConfig,
  BarChartLoaderResult,
} from './bar_chart_loader';
import {
  SQLLineChartLoader,
  LineChartLoaderConfig,
  LineChartLoaderResult,
} from './line_chart_loader';
import {
  SQLPieChartLoader,
  PieChartLoaderConfig,
  PieChartLoaderResult,
} from './pie_chart_loader';
import {
  SQLScatterChartLoader,
  ScatterChartLoaderConfig,
  ScatterChartLoaderResult,
} from './scatter_chart_loader';
import {
  SQLTreemapLoader,
  TreemapLoaderConfig,
  TreemapLoaderResult,
} from './treemap_loader';

/**
 * Configuration for creating a ChartGroup.
 */
export interface ChartGroupConfig {
  /** The trace processor engine to run queries against. */
  readonly engine: Engine;

  /**
   * Base SQL query that all charts in the group share.
   * Filters will be appended as WHERE clauses.
   */
  readonly baseQuery: string;
}

/**
 * Bound loader that automatically applies group filters.
 */
export interface BoundHistogramLoader {
  use(config?: Omit<HistogramLoaderConfig, 'filter'>): HistogramLoaderResult;
}

export interface BoundBarChartLoader {
  use(config: Omit<BarChartLoaderConfig, 'filter'>): BarChartLoaderResult;
}

export interface BoundLineChartLoader {
  use(config?: LineChartLoaderConfig): LineChartLoaderResult;
}

export interface BoundPieChartLoader {
  use(config: Omit<PieChartLoaderConfig, 'filter'>): PieChartLoaderResult;
}

export interface BoundScatterChartLoader {
  use(config?: ScatterChartLoaderConfig): ScatterChartLoaderResult;
}

export interface BoundTreemapLoader {
  use(
    config?: Omit<TreemapLoaderConfig, 'labelFilter' | 'groupFilter'>,
  ): TreemapLoaderResult;
}

/**
 * Histogram loader config without engine/query (provided by group).
 */
export interface GroupHistogramConfig {
  /** Column name for histogram values. */
  readonly valueColumn: string;
}

/**
 * Bar chart loader config without engine/query.
 */
export interface GroupBarChartConfig {
  readonly dimensionColumn: string;
  readonly measureColumn: string;
}

/**
 * Line chart loader config without engine/query.
 */
export interface GroupLineChartConfig {
  readonly xColumn: string;
  readonly yColumn: string;
  readonly seriesColumn?: string;
}

/**
 * Pie chart loader config without engine/query.
 */
export interface GroupPieChartConfig {
  readonly dimensionColumn: string;
  readonly measureColumn: string;
}

/**
 * Scatter chart loader config without engine/query.
 */
export interface GroupScatterChartConfig {
  readonly xColumn: string;
  readonly yColumn: string;
  readonly sizeColumn?: string;
  readonly labelColumn?: string;
  readonly seriesColumn?: string;
}

/**
 * Treemap loader config without engine/query.
 */
export interface GroupTreemapConfig {
  readonly labelColumn: string;
  readonly sizeColumn: string;
  readonly groupColumn?: string;
}

/**
 * ChartGroup manages a shared SQL data source and propagates filters
 * between charts. When a user brushes on one chart, all other charts
 * in the group update with the filtered data.
 *
 * Usage:
 * ```typescript
 * // Create group with base query
 * const charts = new ChartGroup({
 *   engine: trace.engine,
 *   baseQuery: 'SELECT name, dur, ts, category FROM slice WHERE dur > 0',
 * });
 *
 * // Create bound loaders (once, outside view)
 * const histogram = charts.histogram({valueColumn: 'dur'});
 * const barChart = charts.barChart({
 *   dimensionColumn: 'name',
 *   measureColumn: 'dur',
 * });
 *
 * // In view (called on every redraw)
 * view() {
 *   const histData = histogram.use({bucketCount: 20});
 *   const barData = barChart.use({aggregation: 'SUM'});
 *
 *   return m('.dashboard', [
 *     m(Histogram, {
 *       ...histData,
 *       onBrush: (range) => {
 *         charts.setRangeFilter('dur', range.start, range.end);
 *       },
 *     }),
 *     m(BarChart, {
 *       ...barData,
 *       onBrush: (labels) => {
 *         charts.setInFilter('name', labels);
 *       },
 *     }),
 *   ]);
 * }
 *
 * // Cleanup
 * onremove() {
 *   charts.dispose();
 * }
 * ```
 */
export class ChartGroup {
  private readonly engine: Engine;
  private readonly baseQuery: string;
  private whereClause: string = '';
  private readonly loaders: Array<{dispose(): void}> = [];

  constructor(config: ChartGroupConfig) {
    this.engine = config.engine;
    this.baseQuery = config.baseQuery;
  }

  /**
   * Get the base query with current filters applied.
   */
  getFilteredQuery(): string {
    if (this.whereClause === '') {
      return this.baseQuery;
    }
    return `SELECT * FROM (${this.baseQuery}) WHERE ${this.whereClause}`;
  }

  /**
   * Get the current filter as a WHERE clause (without the WHERE keyword).
   * Returns empty string if no filter is set.
   */
  getFilter(): string {
    return this.whereClause;
  }

  /**
   * Set a raw WHERE clause filter.
   *
   * WARNING: The whereClause is interpolated directly into SQL. Only use
   * with trusted, internally-constructed filter strings. Prefer
   * setRangeFilter() or setInFilter() which sanitize their inputs.
   *
   * @param whereClause The filter condition (without WHERE keyword).
   */
  setFilter(whereClause: string): void {
    this.whereClause = whereClause;
  }

  /**
   * Clear the current filter.
   */
  clearFilter(): void {
    this.whereClause = '';
  }

  /**
   * Set a range filter on a column: `column >= min AND column <= max`.
   */
  setRangeFilter(column: string, min: number, max: number): void {
    validateColumnName(column);
    this.whereClause = `${column} >= ${min} AND ${column} <= ${max}`;
  }

  /**
   * Set an IN filter on a column: `column IN (value1, value2, ...)`.
   */
  setInFilter(column: string, values: ReadonlyArray<string | number>): void {
    validateColumnName(column);
    if (values.length === 0) {
      this.whereClause = '';
      return;
    }
    const literals = values.map((v) =>
      typeof v === 'string' ? `'${v.replace(/'/g, "''")}'` : `${v}`,
    );
    this.whereClause = `${column} IN (${literals.join(', ')})`;
  }

  /**
   * Create a bound histogram loader that uses the group's filtered query.
   * Call once (outside view); then call `.use()` on every redraw.
   */
  histogram(config: GroupHistogramConfig): BoundHistogramLoader {
    let loader: SQLHistogramLoader | undefined;
    let lastQuery: string | undefined;
    const group = this;

    const bound = {
      use(useConfig?: Omit<HistogramLoaderConfig, 'filter'>) {
        const query = group.getFilteredQuery();
        if (loader === undefined || lastQuery !== query) {
          loader?.dispose();
          loader = new SQLHistogramLoader({
            engine: group.engine,
            query,
            valueColumn: config.valueColumn,
          });
          lastQuery = query;
        }
        return loader.use(useConfig ?? {});
      },
      dispose() {
        loader?.dispose();
        loader = undefined;
      },
    };
    this.loaders.push(bound);
    return bound;
  }

  /**
   * Create a bound bar chart loader.
   * Call once (outside view); then call `.use()` on every redraw.
   */
  barChart(config: GroupBarChartConfig): BoundBarChartLoader {
    let loader: SQLBarChartLoader | undefined;
    let lastQuery: string | undefined;
    const group = this;

    const bound = {
      use(useConfig: Omit<BarChartLoaderConfig, 'filter'>) {
        const query = group.getFilteredQuery();
        if (loader === undefined || lastQuery !== query) {
          loader?.dispose();
          loader = new SQLBarChartLoader({
            engine: group.engine,
            query,
            dimensionColumn: config.dimensionColumn,
            measureColumn: config.measureColumn,
          });
          lastQuery = query;
        }
        return loader.use(useConfig);
      },
      dispose() {
        loader?.dispose();
        loader = undefined;
      },
    };
    this.loaders.push(bound);
    return bound;
  }

  /**
   * Create a bound line chart loader.
   * Call once (outside view); then call `.use()` on every redraw.
   */
  lineChart(config: GroupLineChartConfig): BoundLineChartLoader {
    let loader: SQLLineChartLoader | undefined;
    let lastQuery: string | undefined;
    const group = this;

    const bound = {
      use(useConfig?: LineChartLoaderConfig) {
        const query = group.getFilteredQuery();
        if (loader === undefined || lastQuery !== query) {
          loader?.dispose();
          loader = new SQLLineChartLoader({
            engine: group.engine,
            query,
            xColumn: config.xColumn,
            yColumn: config.yColumn,
            seriesColumn: config.seriesColumn,
          });
          lastQuery = query;
        }
        return loader.use(useConfig ?? {});
      },
      dispose() {
        loader?.dispose();
        loader = undefined;
      },
    };
    this.loaders.push(bound);
    return bound;
  }

  /**
   * Create a bound pie chart loader.
   * Call once (outside view); then call `.use()` on every redraw.
   */
  pieChart(config: GroupPieChartConfig): BoundPieChartLoader {
    let loader: SQLPieChartLoader | undefined;
    let lastQuery: string | undefined;
    const group = this;

    const bound = {
      use(useConfig: Omit<PieChartLoaderConfig, 'filter'>) {
        const query = group.getFilteredQuery();
        if (loader === undefined || lastQuery !== query) {
          loader?.dispose();
          loader = new SQLPieChartLoader({
            engine: group.engine,
            query,
            dimensionColumn: config.dimensionColumn,
            measureColumn: config.measureColumn,
          });
          lastQuery = query;
        }
        return loader.use(useConfig);
      },
      dispose() {
        loader?.dispose();
        loader = undefined;
      },
    };
    this.loaders.push(bound);
    return bound;
  }

  /**
   * Create a bound scatter chart loader.
   * Call once (outside view); then call `.use()` on every redraw.
   */
  scatterChart(config: GroupScatterChartConfig): BoundScatterChartLoader {
    let loader: SQLScatterChartLoader | undefined;
    let lastQuery: string | undefined;
    const group = this;

    const bound = {
      use(useConfig?: ScatterChartLoaderConfig) {
        const query = group.getFilteredQuery();
        if (loader === undefined || lastQuery !== query) {
          loader?.dispose();
          loader = new SQLScatterChartLoader({
            engine: group.engine,
            query,
            xColumn: config.xColumn,
            yColumn: config.yColumn,
            sizeColumn: config.sizeColumn,
            labelColumn: config.labelColumn,
            seriesColumn: config.seriesColumn,
          });
          lastQuery = query;
        }
        return loader.use(useConfig ?? {});
      },
      dispose() {
        loader?.dispose();
        loader = undefined;
      },
    };
    this.loaders.push(bound);
    return bound;
  }

  /**
   * Create a bound treemap loader.
   * Call once (outside view); then call `.use()` on every redraw.
   */
  treemap(config: GroupTreemapConfig): BoundTreemapLoader {
    let loader: SQLTreemapLoader | undefined;
    let lastQuery: string | undefined;
    const group = this;

    const bound = {
      use(
        useConfig?: Omit<TreemapLoaderConfig, 'labelFilter' | 'groupFilter'>,
      ) {
        const query = group.getFilteredQuery();
        if (loader === undefined || lastQuery !== query) {
          loader?.dispose();
          loader = new SQLTreemapLoader({
            engine: group.engine,
            query,
            labelColumn: config.labelColumn,
            sizeColumn: config.sizeColumn,
            groupColumn: config.groupColumn,
          });
          lastQuery = query;
        }
        return loader.use(useConfig ?? {});
      },
      dispose() {
        loader?.dispose();
        loader = undefined;
      },
    };
    this.loaders.push(bound);
    return bound;
  }

  /**
   * Dispose all loaders created by this group.
   */
  dispose(): void {
    for (const loader of this.loaders) {
      loader.dispose();
    }
    this.loaders.length = 0;
  }
}
