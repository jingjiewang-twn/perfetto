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

import {RelatedEventsOverlay} from '../../components/related_events/related_events_overlay';
import type {ArrowConnection} from '../../components/related_events/arrow_visualiser';
import {
  TrackPinningManager,
  getTrackUriForTrackId,
} from '../../components/related_events/utils';
import {showModal} from '../../widgets/modal';
import {NUM, STR} from '../../trace_processor/query_result';
import {Time} from '../../base/time';
import type {PerfettoPlugin} from '../../public/plugin';
import type {Trace} from '../../public/trace';

import {
  AndroidInputEventSource,
  type InputChainRow,
  type NavTarget,
} from './android_input_event_source';
import {AndroidInputLifecycleTab} from './tab';
import {SLICE_TRACK_KIND} from '../../public/track_kinds';
import type {QueryResult} from '../../base/query_slot';

export default class AndroidInputLifecyclePlugin implements PerfettoPlugin {
  static readonly id = 'com.android.AndroidInputLifecycle';
  static readonly description =
    'Visualise connected input events in the lifecycle from touch to frame, ' +
    "with latencies for the various input stages. Activate by running the command 'Android: View Input Lifecycle'.";

  private visibleRowIds = new Set<string>();
  private lastAppliedEventId?: number;
  private allEventConnections: ArrowConnection[] = [];
  private activeExcludeSpeculative?: boolean;
  private pinnedApp?: string;

  async onTraceLoad(trace: Trace): Promise<void> {
    await trace.engine.query('INCLUDE PERFETTO MODULE android.input;');

    const source = new AndroidInputEventSource(trace);
    const pinningManager = new TrackPinningManager(trace);

    trace.tracks.registerOverlay(
      new RelatedEventsOverlay(trace, () => this.getConnections(trace, source)),
    );

    trace.tabs.registerTab({
      uri: 'com.android.AndroidInputLifecycleTab',
      isEphemeral: false,
      content: {
        getTitle: () => 'Android Input Lifecycle',
        render: () => {
          const {data: rows, isPending} = this.useRowState(trace, source);

          if (rows) {
            this.applyInitialSelection(trace, rows);
          }

          return m(AndroidInputLifecycleTab, {
            trace,
            rows: rows ?? [],
            visibleRowIds: this.visibleRowIds,
            loading: isPending,
            pinningManager,
            onToggleVisibility: (rowId) => this.toggleVisibility(rowId),
            onToggleAllVisibility: () => this.toggleAllVisibility(rows ?? []),
          });
        },
      },
      onHide: () => {
        this.visibleRowIds.clear();
        this.lastAppliedEventId = undefined;
      },
    });

    trace.commands.registerCommand({
      id: 'com.android.openAndroidInputLifecycleTab',
      name: 'Android: View Input Lifecycle',
      callback: () => {
        trace.tabs.showTab('com.android.AndroidInputLifecycleTab');
      },
    });

    trace.commands.registerCommand({
      id: 'com.android.AndroidInputLifecycle.drawAllArrowsWithSpeculative',
      name: 'Android: Draw all input arrows (With speculative)',
      callback: async () => {
        await this.toggleDrawAllArrows(source, false);
      },
    });

    trace.commands.registerCommand({
      id: 'com.android.AndroidInputLifecycle.drawAllArrowsNoSpeculative',
      name: 'Android: Draw all input arrows (No speculative)',
      callback: async () => {
        await this.toggleDrawAllArrows(source, true);
      },
    });

    trace.commands.registerCommand({
      id: 'com.android.AndroidInputLifecycle.pinTracks',
      name: 'Android: Pin input pipeline related tracks',
      callback: async () => {
        const apps = await this.getUniqueInputApps(trace);
        if (apps.length === 0) {
          await showModal({
            title: 'Pin input pipeline related tracks',
            icon: 'warning',
            content: m(
              'p',
              'No Android apps were found receiving input in this trace.',
            ),
            buttons: [{text: 'OK', primary: true}],
          });
          return;
        }

        let selectedApp = apps[0];

        await showModal({
          title: 'Pin input pipeline tracks for app',
          icon: 'help',
          content: () => {
            return m(
              'div',
              m('p', 'Select the Android app you want to check:'),
              m(
                'select',
                {
                  onchange: (e: Event) => {
                    const target = e.target as HTMLSelectElement;
                    selectedApp = target.value;
                  },
                  style: {
                    width: '100%',
                    padding: '8px',
                    borderRadius: '4px',
                    border: '1px solid var(--pf-color-border)',
                    background: 'var(--pf-color-background)',
                    color: 'var(--pf-color-foreground)',
                  },
                },
                apps.map((app) =>
                  m('option', {value: app, selected: app === selectedApp}, app),
                ),
              ),
            );
          },
          buttons: [
            {
              text: 'Pin Tracks',
              primary: true,
              action: async () => {
                this.pinnedApp = selectedApp;
                const allTrackUris = await this.getAllInputTrackUris(trace);
                pinningManager.unpinTracks(allTrackUris);

                const trackUris = await this.getAllInputTrackUris(
                  trace,
                  selectedApp,
                );
                pinningManager.pinTracks(trackUris);

                if (this.activeExcludeSpeculative !== undefined) {
                  const rows = await source.getRowsForApp(
                    this.pinnedApp,
                    this.activeExcludeSpeculative,
                  );
                  this.allEventConnections =
                    this.extractConnectionsFromRows(rows);
                }
                m.redraw();
              },
            },
            {
              text: 'Cancel',
            },
          ],
        });
      },
    });
  }

  private async getUniqueInputApps(trace: Trace): Promise<string[]> {
    const query = `
      INCLUDE PERFETTO MODULE android.input;
      SELECT DISTINCT process_name
      FROM android_input_events
      -- Filter for actual app window channels (e.g. "process/activity" containing a "/")
      -- and exclude system channels (like "PointerEventDispatcher" or "[Gesture Monitor]").
      WHERE process_name IS NOT NULL AND event_channel LIKE '%/%'
      ORDER BY process_name;
    `;
    const result = await trace.engine.query(query);
    const apps: string[] = [];
    const it = result.iter({process_name: STR});
    for (; it.valid(); it.next()) {
      apps.push(it.process_name);
    }
    return apps;
  }

  private async getAllInputTrackUris(
    trace: Trace,
    processName?: string,
  ): Promise<string[]> {
    const processFilter = processName ? `'${processName}'` : 'NULL';
    const query = `
      INCLUDE PERFETTO MODULE android.input;
      SELECT track_id FROM (
        SELECT track_id, MIN(priority) AS min_priority FROM (
          SELECT track_id, 20 AS priority FROM slice 
          WHERE ts IN (SELECT read_time FROM android_input_events WHERE process_name = ${processFilter} OR ${processFilter} IS NULL) 
            AND name GLOB 'UnwantedInteractionBlocker::notifyMotion*'
            AND track_id != 0
          UNION ALL
          SELECT dispatch_track_id AS track_id, 30 AS priority FROM android_input_events 
          WHERE dispatch_track_id IS NOT NULL 
            AND (process_name = ${processFilter} OR ${processFilter} IS NULL)
          UNION ALL
          SELECT receive_track_id AS track_id, 40 AS priority FROM android_input_events 
          WHERE receive_track_id IS NOT NULL 
            AND (process_name = ${processFilter} OR ${processFilter} IS NULL)
          UNION ALL
          SELECT track_id, 50 AS priority FROM _input_consumers_lookup 
          WHERE cookie IN (SELECT event_seq FROM android_input_events WHERE process_name = ${processFilter} OR ${processFilter} IS NULL)
          UNION ALL
          SELECT track_id, 60 AS priority FROM _frame_choreographer_lookup 
          WHERE frame_id IN (SELECT frame_id FROM android_input_events WHERE process_name = ${processFilter} OR ${processFilter} IS NULL)
        )
        GROUP BY track_id
      )
      ORDER BY min_priority ASC;
    `;
    const result = await trace.engine.query(query);
    const trackUris: string[] = [];
    const it = result.iter({track_id: NUM});
    for (; it.valid(); it.next()) {
      trackUris.push(getTrackUriForTrackId(trace, it.track_id));
    }
    return trackUris;
  }

  private async toggleDrawAllArrows(
    source: AndroidInputEventSource,
    excludeSpeculative: boolean,
  ): Promise<void> {
    if (this.activeExcludeSpeculative === excludeSpeculative) {
      this.allEventConnections = [];
      this.activeExcludeSpeculative = undefined;
      m.redraw();
      return;
    }

    const rows = await source.getRowsForApp(this.pinnedApp, excludeSpeculative);
    this.allEventConnections = this.extractConnectionsFromRows(rows);
    this.activeExcludeSpeculative = excludeSpeculative;
    m.redraw();
  }

  private getConnections(
    trace: Trace,
    source: AndroidInputEventSource,
  ): ArrowConnection[] {
    const connections: ArrowConnection[] = [...this.allEventConnections];
    const {data: rows} = this.useRowState(trace, source);
    if (!rows) return connections;

    const visibleRows = rows.filter((r) => this.visibleRowIds.has(r.uiRowId));
    connections.push(...this.extractConnectionsFromRows(visibleRows));
    return connections;
  }

  private extractConnectionsFromRows(rows: InputChainRow[]): ArrowConnection[] {
    const connections: ArrowConnection[] = [];
    for (const row of rows) {
      const steps = [
        row.navReader,
        row.navDispatch,
        row.navReceive,
        row.navConsume,
        row.navFrame,
      ].filter((s): s is NavTarget => s !== undefined);

      for (let i = 0; i < steps.length - 1; i++) {
        const start = steps[i];
        const end = steps[i + 1];
        connections.push({
          start: {
            trackUri: start.trackUri,
            ts: Time.add(start.ts, start.dur),
            depth: start.depth,
          },
          end: {
            trackUri: end.trackUri,
            ts: end.ts,
            depth: end.depth,
          },
        });
      }
    }
    return connections;
  }

  private useRowState(
    trace: Trace,
    source: AndroidInputEventSource,
  ): QueryResult<InputChainRow[]> {
    const selection = trace.selection.selection;

    if (selection.kind !== 'track_event') {
      return {data: [], isPending: false, isFresh: true};
    }

    const track = trace.tracks.getTrack(selection.trackUri);
    if (!track?.tags?.kinds?.includes(SLICE_TRACK_KIND)) {
      return {data: [], isPending: false, isFresh: true};
    }

    return source.use(selection.eventId);
  }

  private applyInitialSelection(trace: Trace, rows: InputChainRow[]) {
    const selection = trace.selection.selection;
    if (selection.kind !== 'track_event') return;

    const eventId = selection.eventId;
    if (this.lastAppliedEventId === eventId) return;

    this.lastAppliedEventId = eventId;
    this.visibleRowIds.clear();

    for (const row of rows) {
      const ids = [
        row.navReader?.id,
        row.navDispatch?.id,
        row.navReceive?.id,
        row.navConsume?.id,
        row.navFrame?.id,
      ];
      if (ids.includes(eventId)) {
        this.visibleRowIds.add(row.uiRowId);
        break;
      }
    }
  }

  private toggleVisibility(rowId: string) {
    if (this.visibleRowIds.has(rowId)) {
      this.visibleRowIds.delete(rowId);
    } else {
      this.visibleRowIds.add(rowId);
    }
  }

  private toggleAllVisibility(rows: InputChainRow[]) {
    const allVisible = rows.every((r) => this.visibleRowIds.has(r.uiRowId));
    if (allVisible) {
      this.visibleRowIds.clear();
    } else {
      rows.forEach((r) => this.visibleRowIds.add(r.uiRowId));
    }
  }
}
