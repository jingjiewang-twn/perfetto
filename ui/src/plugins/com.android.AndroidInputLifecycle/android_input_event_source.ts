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

import type {Trace} from '../../public/trace';
import {
  LONG_NULL,
  NUM_NULL,
  STR_NULL,
  type QueryResult as DbQueryResult,
} from '../../trace_processor/query_result';
import {type duration, type time, Time, Duration} from '../../base/time';
import {
  getTrackUriForTrackId,
  enrichDepths,
} from '../../components/related_events/utils';
import {QuerySlot, type QueryResult} from '../../base/query_slot';

export interface NavTarget {
  id: number;
  trackUri: string;
  ts: time;
  dur: duration;
  depth: number;
}

export interface InputChainRow {
  uiRowId: string;
  channel: string;
  totalLatency: duration | null;

  durReader: duration | null;
  deltaDispatch: duration | null;
  deltaReceive: duration | null;
  deltaConsume: duration | null;
  deltaFrame: duration | null;

  navReader?: NavTarget;
  navDispatch?: NavTarget;
  navConsume?: NavTarget;
  navReceive?: NavTarget;
  navFrame?: NavTarget;

  allTrackUris: string[];
}

export class AndroidInputEventSource {
  private readonly dataSlot = new QuerySlot<InputChainRow[]>();

  constructor(private readonly trace: Trace) {}

  use(sliceId: number): QueryResult<InputChainRow[]> {
    return this.dataSlot.use({
      key: {sliceId},
      queryFn: () => this.getRows(sliceId),
    });
  }

  async getRows(sliceId: number): Promise<InputChainRow[]> {
    const rows = await this.fetchRows(sliceId);
    await this.enrichAllDepths(rows);
    return rows;
  }

  private async fetchRows(sliceId: number): Promise<InputChainRow[]> {
    const result = await this.trace.engine.query(
      `SELECT * FROM _android_input_lifecycle_by_slice_id(${sliceId})`,
    );
    return this.mapIteratorToRows(result);
  }

  async getRowsForApp(
    processName?: string,
    excludeSpeculative = false,
  ): Promise<InputChainRow[]> {
    const processFilter = processName ? `'${processName}'` : 'NULL';
    const speculativeFilter = excludeSpeculative ? '1' : '0';
    const query = `
      INCLUDE PERFETTO MODULE android.input;
      SELECT
        e.input_event_id AS input_id,
        e.event_channel AS channel,
        e.end_to_end_latency_dur AS total_latency,
        e.read_time AS ts_reader,
        e.dispatch_ts AS ts_dispatch,
        e.receive_ts AS ts_receive,
        s_cons.ts AS ts_consume,
        s_frame.ts AS ts_frame,
        s_read.id AS id_reader,
        s_read.track_id AS track_reader,
        s_read.dur AS dur_reader,
        s_disp.id AS id_dispatch,
        e.dispatch_track_id AS track_dispatch,
        s_disp.dur AS dur_dispatch,
        s_recv.id AS id_receive,
        e.receive_track_id AS track_receive,
        s_recv.dur AS dur_receive,
        s_cons.id AS id_consume,
        s_cons.track_id AS track_consume,
        s_cons.dur AS dur_consume,
        s_frame.id AS id_frame,
        s_frame.track_id AS track_frame,
        s_frame.dur AS dur_frame,
        e.is_speculative_frame
      FROM android_input_events AS e
      LEFT JOIN slice AS s_read
        ON s_read.ts = e.read_time
        AND s_read.track_id != 0
        AND s_read.name GLOB 'UnwantedInteractionBlocker::notifyMotion*'
      LEFT JOIN slice AS s_disp
        ON s_disp.ts = e.dispatch_ts
        AND s_disp.track_id = e.dispatch_track_id
      LEFT JOIN slice AS s_recv
        ON s_recv.ts = e.receive_ts
        AND s_recv.track_id = e.receive_track_id
      LEFT JOIN _input_consumers_lookup AS s_cons
        ON s_cons.cookie = e.event_seq
      LEFT JOIN _frame_choreographer_lookup AS s_frame
        ON s_frame.frame_id = CAST(e.frame_id AS LONG)
      WHERE e.event_channel LIKE '%/%'
        AND (e.process_name = ${processFilter} OR ${processFilter} IS NULL)
        AND (${speculativeFilter} = 0 OR e.is_speculative_frame = 0 OR e.is_speculative_frame IS NULL);
    `;
    const result = await this.trace.engine.query(query);
    const rows = this.mapIteratorToRows(result);
    await this.enrichAllDepths(rows);
    return rows;
  }

  private mapIteratorToRows(result: DbQueryResult): InputChainRow[] {
    const rows: InputChainRow[] = [];
    let index = 0;

    const it = result.iter({
      input_id: STR_NULL,
      channel: STR_NULL,
      total_latency: LONG_NULL,

      ts_reader: LONG_NULL,
      id_reader: NUM_NULL,
      track_reader: NUM_NULL,
      dur_reader: LONG_NULL,

      ts_dispatch: LONG_NULL,
      id_dispatch: NUM_NULL,
      track_dispatch: NUM_NULL,
      dur_dispatch: LONG_NULL,

      ts_receive: LONG_NULL,
      id_receive: NUM_NULL,
      track_receive: NUM_NULL,
      dur_receive: LONG_NULL,

      ts_consume: LONG_NULL,
      id_consume: NUM_NULL,
      track_consume: NUM_NULL,
      dur_consume: LONG_NULL,

      ts_frame: LONG_NULL,
      id_frame: NUM_NULL,
      track_frame: NUM_NULL,
      dur_frame: LONG_NULL,
      is_speculative_frame: NUM_NULL,
    });

    while (it.valid()) {
      const navReader = this.makeNav(
        it.id_reader,
        it.track_reader,
        it.ts_reader,
        it.dur_reader,
      );
      const navDispatch = this.makeNav(
        it.id_dispatch,
        it.track_dispatch,
        it.ts_dispatch,
        it.dur_dispatch,
      );
      const navReceive = this.makeNav(
        it.id_receive,
        it.track_receive,
        it.ts_receive,
        it.dur_receive,
      );
      const navConsume = this.makeNav(
        it.id_consume,
        it.track_consume,
        it.ts_consume,
        it.dur_consume,
      );
      const navFrame = this.makeNav(
        it.id_frame,
        it.track_frame,
        it.ts_frame,
        it.dur_frame,
      );

      const allTrackUris: string[] = [];
      for (const nav of [
        navReader,
        navDispatch,
        navReceive,
        navConsume,
        navFrame,
      ]) {
        if (nav) allTrackUris.push(nav.trackUri);
      }

      rows.push({
        uiRowId: `row-${index++}`,
        channel: it.channel ?? '',
        totalLatency:
          it.total_latency !== null ? Duration.fromRaw(it.total_latency) : null,
        durReader:
          it.dur_reader !== null ? Duration.fromRaw(it.dur_reader) : null,
        deltaDispatch:
          it.ts_dispatch !== null && it.ts_reader !== null
            ? Duration.fromRaw(it.ts_dispatch - it.ts_reader)
            : null,
        deltaReceive:
          it.ts_receive !== null && it.ts_dispatch !== null
            ? Duration.fromRaw(it.ts_receive - it.ts_dispatch)
            : null,
        deltaConsume:
          it.ts_consume !== null && it.ts_receive !== null
            ? Duration.fromRaw(it.ts_consume - it.ts_receive)
            : null,
        deltaFrame:
          it.ts_frame !== null && it.ts_consume !== null
            ? Duration.fromRaw(it.ts_frame - it.ts_consume)
            : null,
        navReader,
        navDispatch,
        navReceive,
        navConsume,
        navFrame,
        allTrackUris,
      });

      it.next();
    }

    return rows;
  }

  private async enrichAllDepths(rows: InputChainRow[]) {
    const targets: NavTarget[] = [];
    for (const row of rows) {
      for (const nav of [
        row.navReader,
        row.navDispatch,
        row.navReceive,
        row.navConsume,
        row.navFrame,
      ]) {
        if (nav) targets.push(nav);
      }
    }
    if (targets.length === 0) return;
    await enrichDepths(this.trace, targets);
  }

  private makeNav(
    id: number | null,
    trackId: number | null,
    ts: bigint | null,
    dur: bigint | null,
  ): NavTarget | undefined {
    if (id === null || trackId === null || ts === null) return undefined;
    return {
      id,
      trackUri: getTrackUriForTrackId(this.trace, trackId),
      ts: Time.fromRaw(ts),
      dur: Duration.fromRaw(dur ?? 0n),
      depth: 0,
    };
  }
}
