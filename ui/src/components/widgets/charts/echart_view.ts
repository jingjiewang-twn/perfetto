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

import m from 'mithril';
import * as echarts from 'echarts/core';
import {
  BarChart as EBarChart,
  LineChart as ELineChart,
  PieChart as EPieChart,
  ScatterChart as EScatterChart,
  TreemapChart as ETreemapChart,
} from 'echarts/charts';
import {
  GridComponent,
  TooltipComponent,
  LegendComponent,
  DataZoomComponent,
  BrushComponent,
  ToolboxComponent,
} from 'echarts/components';
import {CanvasRenderer} from 'echarts/renderers';
import type {EChartsType} from 'echarts/core';
import {classNames} from '../../../base/classnames';
import {SimpleResizeObserver} from '../../../base/resize_observer';
import {Spinner} from '../../../widgets/spinner';

let echartsInitialized = false;

function ensureEChartsSetup(): void {
  if (echartsInitialized) return;
  echartsInitialized = true;
  echarts.use([
    EBarChart,
    ELineChart,
    EPieChart,
    EScatterChart,
    ETreemapChart,
    GridComponent,
    TooltipComponent,
    LegendComponent,
    DataZoomComponent,
    BrushComponent,
    ToolboxComponent,
    CanvasRenderer,
  ]);
}

/**
 * Typed params for the ECharts `brushEnd` event.
 * Used by chart brush handlers to extract selected ranges.
 */
export interface EChartBrushEndParams {
  readonly areas?: ReadonlyArray<{
    readonly coordRange?: [number, number];
  }>;
}

/**
 * Typed params for ECharts click/interaction events.
 */
export interface EChartClickParams {
  readonly name?: string;
  readonly seriesName?: string;
  readonly dataIndex?: number;
  readonly value?: unknown;
  readonly data?: unknown;
  readonly marker?: string;
  readonly color?: string;
  readonly percent?: number;
}

/**
 * Event handler binding for an ECharts instance.
 * Handlers are wrapped by EChartView to call `m.redraw()` automatically
 * after each invocation, so callers do not need to trigger redraws.
 */
export interface EChartEventHandler {
  readonly eventName: string;
  readonly handler: (...args: unknown[]) => void;
}

export interface EChartViewAttrs {
  /**
   * ECharts option to render. When undefined, a loading spinner is shown.
   */
  readonly option: echarts.EChartsCoreOption | undefined;

  /**
   * Height of the chart in pixels. Defaults to 200.
   */
  readonly height?: number;

  /**
   * Fill parent container. Defaults to false.
   */
  readonly fillParent?: boolean;

  /**
   * Custom class name for the container.
   */
  readonly className?: string;

  /**
   * Show empty state instead of loading. Defaults to false.
   */
  readonly empty?: boolean;

  /**
   * Event handlers to attach to the ECharts instance.
   */
  readonly eventHandlers?: ReadonlyArray<EChartEventHandler>;

  /**
   * Brush type to activate immediately. When set, brush mode is enabled
   * automatically without requiring user to click a toolbox button.
   */
  readonly activeBrushType?: 'rect' | 'lineX' | 'lineY';
}

const DEFAULT_HEIGHT = 200;

export class EChartView implements m.ClassComponent<EChartViewAttrs> {
  private chart?: EChartsType;
  private resizeObs?: Disposable;
  private prevHandlers: ReadonlyArray<EChartEventHandler> = [];
  private prevBrushType?: string;
  private resizePending = false;
  private prevOptionJson?: string;

  oncreate({dom, attrs}: m.CVnodeDOM<EChartViewAttrs>) {
    ensureEChartsSetup();
    const container = dom.querySelector(
      '.pf-echart-view__canvas',
    ) as HTMLElement | null;
    if (container === null) return;

    this.chart = echarts.init(container);
    if (attrs.option !== undefined) {
      this.chart.setOption(attrs.option);
      this.prevOptionJson = JSON.stringify(attrs.option);
    }
    this.syncHandlers(attrs.eventHandlers ?? []);
    this.activateBrush(attrs.activeBrushType);
    // Schedule a resize after creation so ECharts picks up the correct
    // container dimensions (the canvas may have been hidden/zero-sized).
    this.scheduleResize();

    this.resizeObs = new SimpleResizeObserver(dom, () => {
      this.scheduleResize();
    });
  }

  onupdate({attrs}: m.CVnodeDOM<EChartViewAttrs>) {
    if (this.chart === undefined) return;
    if (attrs.option !== undefined) {
      const optionJson = JSON.stringify(attrs.option);
      if (optionJson !== this.prevOptionJson) {
        this.prevOptionJson = optionJson;
        this.chart.setOption(attrs.option, {notMerge: true});
        // notMerge replaces the entire option, which resets the internal
        // brush state. Clear the cached type so activateBrush re-dispatches.
        this.prevBrushType = undefined;
        // The canvas may have been display:none (loading state) when
        // echarts.init() ran, giving ECharts 0×0 dimensions. Now that
        // the option is set the canvas is visible, so resize to pick up
        // the correct container dimensions.
        this.scheduleResize();
      }
    }
    this.syncHandlers(attrs.eventHandlers ?? []);
    this.activateBrush(attrs.activeBrushType);
  }

  private scheduleResize(): void {
    // Batch all resize requests via requestAnimationFrame to avoid
    // triggering ResizeObserver loop warnings. Multiple resize requests
    // within the same frame are coalesced into a single resize.
    if (this.resizePending || this.chart === undefined) return;
    this.resizePending = true;
    requestAnimationFrame(() => {
      this.chart?.resize();
      this.resizePending = false;
    });
  }

  private activateBrush(brushType: string | undefined): void {
    if (this.chart === undefined || brushType === undefined) return;
    // Only re-dispatch when brush type actually changes to avoid
    // firing requestAnimationFrame on every Mithril redraw.
    if (brushType === this.prevBrushType) return;
    this.prevBrushType = brushType;

    const chart = this.chart;
    requestAnimationFrame(() => {
      chart.dispatchAction({
        type: 'takeGlobalCursor',
        key: 'brush',
        brushOption: {
          brushType,
          brushMode: 'single',
        },
      });
    });
  }

  onremove() {
    if (this.resizeObs) {
      this.resizeObs[Symbol.dispose]();
      this.resizeObs = undefined;
    }
    this.detachAllHandlers();
    if (this.chart) {
      this.chart.dispose();
      this.chart = undefined;
    }
  }

  view({attrs}: m.Vnode<EChartViewAttrs>) {
    const height = attrs.height ?? DEFAULT_HEIGHT;
    const isLoading = attrs.option === undefined && !attrs.empty;
    const isEmpty = attrs.empty === true;

    return m(
      '.pf-echart-view',
      {
        className: classNames(
          attrs.fillParent && 'pf-echart-view--fill-parent',
          attrs.className,
        ),
        // When fillParent is set, let the CSS class control height (100%)
        // instead of setting an explicit pixel height via inline style.
        style: attrs.fillParent ? undefined : {height: `${height}px`},
      },
      [
        m('.pf-echart-view__canvas', {
          className: classNames(
            (isLoading || isEmpty) && 'pf-echart-view__canvas--hidden',
          ),
        }),
        isLoading && m('.pf-echart-view__loading', m(Spinner)),
        isEmpty && m('.pf-echart-view__empty', 'No data to display'),
      ],
    );
  }

  private syncHandlers(handlers: ReadonlyArray<EChartEventHandler>): void {
    this.detachAllHandlers();
    const wrapped: EChartEventHandler[] = [];
    for (const h of handlers) {
      // Wrap each handler to trigger a Mithril redraw after it executes,
      // so chart event handlers don't need to call m.redraw() manually.
      const wrappedHandler = (...args: unknown[]) => {
        h.handler(...args);
        m.redraw();
      };
      this.chart?.on(h.eventName, wrappedHandler);
      wrapped.push({eventName: h.eventName, handler: wrappedHandler});
    }
    this.prevHandlers = wrapped;
  }

  private detachAllHandlers(): void {
    for (const h of this.prevHandlers) {
      this.chart?.off(h.eventName, h.handler);
    }
    this.prevHandlers = [];
  }
}

/**
 * Theme colors returned by getPerfettoThemeColors().
 */
export interface ThemeColors {
  readonly textColor: string;
  readonly borderColor: string;
  readonly backgroundColor: string;
  readonly accentColor: string;
  readonly chartColors: readonly string[];
}

// Fallback chart colors when CSS variables are not defined.
const CHART_COLOR_FALLBACKS = [
  '#4285f4',
  '#ea4335',
  '#fbbc04',
  '#34a853',
  '#ff6d01',
  '#46bdc6',
  '#9334e6',
  '#185abc',
];

// Cache for theme colors to avoid repeated getComputedStyle calls.
let cachedTheme: ThemeColors | undefined;
let cacheKey: string | undefined;

/**
 * Read Perfetto theme colors from CSS variables. Returns resolved hex
 * values that ECharts Canvas renderer can use.
 *
 * Results are cached and invalidated when a theme-specific CSS variable
 * changes (detected by sampling --pf-color-text and --pf-color-background).
 */
export function getPerfettoThemeColors(): ThemeColors {
  // Build a cache key from two representative CSS variables rather than
  // document.className, which can change for non-theme reasons.
  const style = getComputedStyle(document.documentElement);
  const currentKey =
    style.getPropertyValue('--pf-color-text').trim() +
    '|' +
    style.getPropertyValue('--pf-color-background').trim();
  if (cachedTheme !== undefined && cacheKey === currentKey) {
    return cachedTheme;
  }

  const get = (name: string, fallback: string): string =>
    style.getPropertyValue(name).trim() || fallback;

  const chartColors = CHART_COLOR_FALLBACKS.map((fb, i) =>
    get(`--pf-chart-color-${i + 1}`, fb),
  );

  cachedTheme = {
    textColor: get('--pf-color-text', '#1f1f1f'),
    borderColor: get('--pf-color-border', '#dadce0'),
    backgroundColor: get('--pf-color-background', '#ffffff'),
    accentColor: get('--pf-color-accent', '#1a73e8'),
    chartColors,
  };
  cacheKey = currentKey;
  return cachedTheme;
}
