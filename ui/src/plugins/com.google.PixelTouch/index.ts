// Copyright (C) 2026 The Android Open Source Project
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
// http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import {PerfettoPlugin} from '../../public/plugin';
import {Trace} from '../../public/trace';
import {RowIteratorBase} from '../../trace_processor/query_result';
import {PixelTouchOverlay} from './overlays';
import {PipelineStep} from './types';

class PixelTouchPlugin implements PerfettoPlugin {
  static readonly id = 'com.google.PixelTouch';

  private trackUris = new Map<string, string>();

  async onTraceLoad(trace: Trace): Promise<void> {
    // 1. Fetch timestamp data and pipeline steps
    const {steps, sliceIds} = await this.fetchPipelineData(trace);

    // 2. Resolve URIs from the identified slice IDs
    const resolvedUris = new Map<string, string>();
    for (const [key, id] of sliceIds.entries()) {
      if (key === 'irq_track_id' || key === 'frame_tx_track_id') {
        // Special case: this is already a track ID, not a slice ID
        const uri = await this.getTrackUriByTrackId(trace, id);
        if (uri) resolvedUris.set(key, uri);
      } else {
        const uri = await this.getTrackUriBySliceId(trace, id);
        if (uri) resolvedUris.set(key, uri);
      }
    }
    this.trackUris = resolvedUris;

    // 3. Fetch VSync timestamps
    const vsyncRes = await trace.engine.query(`
      SELECT ts FROM slice WHERE name GLOB 'vsync:*' ORDER BY ts
    `);
    const vsyncs: bigint[] = [];
    for (const it = vsyncRes.iter({}); it.valid(); it.next()) {
      vsyncs.push(it.get('ts') as bigint);
    }

    // 4. Construct the overlay with resolved URIs
    // We fall back to empty string if not found, though we should have them if sliceIds were valid.
    const thUri = resolvedUris.get('th_slice_id') ?? '';
    const bhUri = resolvedUris.get('bh_slice_id') ?? '';
    const taUri = resolvedUris.get('ta_slice_id') ?? '';
    const irUri = resolvedUris.get('input_reader_slice_id') ?? '';
    const dispatcherUri = resolvedUris.get('dispatcher_slice_id') ?? '';
    const deliverUri = resolvedUris.get('deliver_slice_id') ?? '';
    const drawFrameUri = resolvedUris.get('draw_frame_slice_id') ?? '';
    const compositeUri = resolvedUris.get('composite_slice_id') ?? '';
    const dpuUri = resolvedUris.get('dpu_slice_id') ?? '';
    const frameTxUri = resolvedUris.get('frame_tx_track_id') ?? '';

    trace.tracks.registerOverlay(
      new PixelTouchOverlay(
        thUri,
        steps,
        bhUri,
        taUri,
        irUri,
        dispatcherUri,
        deliverUri,
        drawFrameUri,
        compositeUri,
        dpuUri,
        frameTxUri,
        vsyncs,
      ),
    );

    // 5. Register commands
    trace.commands.registerCommand({
      id: 'com.google.PixelTouch#MoveTracksToBottom',
      name: 'Pixel Touch: Move Tracks to Bottom',
      callback: () => this.moveTracksToBottom(trace),
    });
  }

  private async getTrackUriBySliceId(
    trace: Trace,
    sliceId: bigint,
  ): Promise<string | undefined> {
    const result = await trace.engine.query(`
      SELECT track_id FROM slice WHERE id = ${sliceId} LIMIT 1
    `);
    if (result.numRows() === 0) return undefined;
    const trackId = Number(result.iter({}).get('track_id'));
    return this.getTrackUriByTrackId(trace, trackId);
  }

  private async getTrackUriByTrackId(
    trace: Trace,
    trackId: number | bigint,
  ): Promise<string | undefined> {
    const idVal = Number(trackId);
    const track = trace.tracks.findTrack((t) => {
      const trackIds = t.tags?.trackIds;
      return Array.isArray(trackIds) && trackIds.includes(idVal);
    });
    return track?.uri;
  }

  // Helper to check if a row has all required IDs
  private isValidRow(it: RowIteratorBase): boolean {
    const keys = [
      'th_slice_id',
      'bh_slice_id',
      'ta_slice_id',
      'input_reader_slice_id',
      'dispatcher_slice_id',
      'deliver_slice_id',
      'draw_frame_slice_id',
      'composite_slice_id',
      'dpu_slice_id',
      'irq_track_id',
      'frame_tx_track_id',
    ];
    for (const k of keys) {
      const val = it.get(k);
      if (val === null || val === undefined || val === 0n) return false;
    }
    return true;
  }

  private async fetchPipelineData(
    trace: Trace,
  ): Promise<{steps: PipelineStep[]; sliceIds: Map<string, bigint>}> {
    const pipeRes = await trace.engine.query(`
      -- Stage 1: Top Half
      DROP TABLE IF EXISTS top_half_events;
      CREATE PERFETTO TABLE top_half_events AS
      SELECT
        s.id AS th_slice_id,
        s.ts AS th_start_ts,
        s.dur AS th_dur,
        c.value AS irq_idx,
        c.track_id AS irq_track_id
      FROM slice s
      JOIN counter c ON c.ts >= s.ts AND c.ts <= s.ts + s.dur
      WHERE s.name LIKE 'IRQ (synaptics_tcm)%'
        AND c.track_id = (SELECT id FROM track WHERE name = 'gti_th_irq_index' LIMIT 1);

      -- Stage 2: Bottom Half
      DROP TABLE IF EXISTS bottom_half_events;
      CREATE PERFETTO TABLE bottom_half_events AS
      WITH bh_base AS (
        SELECT 
          id AS bh_slice_id, ts AS bh_start_ts, dur AS bh_dur, track_id,
          CAST(STR_SPLIT(STR_SPLIT(name, 'IRQ_IDX=', 1), '.', 0) AS INT64) AS irq_idx
        FROM slice
        WHERE name LIKE 'gti_irq_thread_fn: IRQ_IDX=%'
      )
      SELECT 
        bh_base.*,
        (SELECT CAST(STR_SPLIT(STR_SPLIT(s.name, 'IN_TS=', 1), '.', 0) AS INT64)
         FROM slice s
         WHERE s.track_id = bh_base.track_id AND s.ts >= bh_base.bh_start_ts 
         AND s.ts <= bh_base.bh_start_ts + bh_base.bh_dur AND s.name LIKE 'goog_offload_populate_frame:%' LIMIT 1) AS in_ts
      FROM bh_base;

      -- Stage 3: Touch Algorithm
      DROP TABLE IF EXISTS ta_events;
      CREATE PERFETTO TABLE ta_events AS
      SELECT 
        s.id AS ta_slice_id, s.ts AS ta_ts, s.dur AS ta_dur,
        CAST(STR_SPLIT(STR_SPLIT(s.name, 'IN_TS=', 1), '.', 0) AS INT64) AS in_ts,
        IFNULL((
          SELECT c.value
          FROM counter c
          WHERE c.track_id = (SELECT id FROM track WHERE name = 'Resample latency offset' LIMIT 1)
          AND c.ts >= s.ts AND c.ts <= s.ts + s.dur
          LIMIT 1
        ), 0) AS resample_latency_offset
      FROM slice s
      WHERE s.name LIKE 'algo->processFrame:%';

      -- Stage 4: Input Reader
      DROP TABLE IF EXISTS reader_events;
      CREATE PERFETTO TABLE reader_events AS
      SELECT 
        id AS input_reader_slice_id, ts AS ir_ts, dur AS ir_dur,
        STR_SPLIT(STR_SPLIT(name, 'id=', 1), ',', 0) AS event_id,
        CAST(STR_SPLIT(STR_SPLIT(name, 'ktime=', 1), ')', 0) AS INT64) AS ktime_ns
      FROM slice
      WHERE name LIKE 'UnwantedInteractionBlocker::notifyMotion%';

      -- Stage 5: Input Dispatcher (Pre-sorted)
      DROP TABLE IF EXISTS dispatcher_events;
      CREATE PERFETTO TABLE dispatcher_events AS
      SELECT 
        id AS dispatcher_slice_id,
        ts AS idp_start_ts,
        ts + dur AS idp_end_ts,
        STR_SPLIT(STR_SPLIT(name, 'id=', 1), ')', 0) AS event_id,
        STR_SPLIT(STR_SPLIT(name, 'inputChannel=', 1), ',', 0) AS input_channel
      FROM slice
      WHERE name LIKE 'prepareDispatchCycleLocked%';

      -- Stage 6: Delivery Slices
      DROP TABLE IF EXISTS deliver_events;
      CREATE PERFETTO TABLE deliver_events AS
      SELECT
        parent.id AS deliver_slice_id,
        parent.ts AS deliver_ts,
        parent.dur AS deliver_dur,
        STR_SPLIT(STR_SPLIT(parent.name, 'id=', 1), ' ', 0) AS event_id,
        STR_SPLIT(STR_SPLIT(child.name, 'inputChannel=', 1), ',', 0) AS input_channel,
        grandparent.name AS grandparent_name
      FROM slice parent
      JOIN slice grandparent ON parent.parent_id = grandparent.id
      JOIN slice child ON child.parent_id = parent.id
      WHERE parent.name LIKE 'deliverInputEvent src=%'
        AND child.name LIKE 'sendMessage(inputChannel=%';

      DROP TABLE IF EXISTS dispatcher_delivery_map;
      CREATE PERFETTO TABLE dispatcher_delivery_map AS
      SELECT 
        idp.*,
        (
          SELECT de.deliver_slice_id 
          FROM dispatcher_events idp_inner
          JOIN deliver_events de ON idp_inner.event_id = de.event_id AND idp_inner.input_channel = de.input_channel
          WHERE idp_inner.input_channel = idp.input_channel
            AND idp_inner.idp_start_ts >= idp.idp_start_ts
            AND idp_inner.idp_start_ts < idp.idp_start_ts + 100000000
          LIMIT 1
        ) AS final_deliver_id
      FROM dispatcher_events idp;

      -- Stage 7: Draw Frame
      DROP TABLE IF EXISTS draw_frame_events;
      CREATE PERFETTO TABLE draw_frame_events AS
      SELECT
        grandparent.id AS draw_frame_slice_id,
        grandparent.ts AS draw_frame_ts,
        grandparent.dur AS draw_frame_dur,
        STR_SPLIT(STR_SPLIT(child.name, 'inputEventId=', 1), ')', 0) AS event_id
      FROM slice child
      JOIN slice parent ON child.parent_id = parent.id
      JOIN slice grandparent ON parent.parent_id = grandparent.id
      WHERE child.name LIKE 'frameTimelineInfo%'
        AND grandparent.name LIKE 'DrawFrames %';

      -- Stage 8: Composite
      DROP TABLE IF EXISTS composite_events;
      CREATE PERFETTO TABLE composite_events AS
      WITH transaction_events AS (
        SELECT 
          STR_SPLIT(name, ': ', 1) AS event_id,
          parent_id
        FROM slice
        WHERE name LIKE 'TransactionInputEventId: %'
          AND event_id != '0x0'
      ),
      frame_events AS (
        SELECT
          t.event_id,
          STR_SPLIT(ggp.name, ' ', 1) AS frame_id
        FROM transaction_events t
        JOIN slice p ON t.parent_id = p.id
        JOIN slice gp ON p.parent_id = gp.id
        JOIN slice ggp ON gp.parent_id = ggp.id
        WHERE ggp.name LIKE 'commit %'
      )
      SELECT
        c.id AS composite_slice_id,
        c.ts AS composite_ts,
        c.dur AS composite_dur,
        f.event_id
      FROM frame_events f
      JOIN slice c ON c.name = 'composite ' || f.frame_id;

      -- Stage 9: DPU
      DROP TABLE IF EXISTS dpu_events;
      CREATE PERFETTO TABLE dpu_events AS
      SELECT
        c.event_id,
        s.id AS dpu_slice_id,
        s.ts AS dpu_ts,
        s.dur AS dpu_dur
      FROM composite_events c
      JOIN slice s ON s.id = (
        SELECT id
        FROM slice
        WHERE name = 'vs_drm_commit_tail'
        AND ts >= c.composite_ts
        AND ts < c.composite_ts + c.composite_dur
        ORDER BY ts ASC
        LIMIT 1
      );

      -- Stage 10: Frame TX (Counter)
      DROP TABLE IF EXISTS frame_tx_events;
      CREATE PERFETTO TABLE frame_tx_events AS
      SELECT
        d.event_id,
        c_start.ts AS frame_tx_ts,
        MIN(c_end.ts) - c_start.ts AS frame_tx_dur,
        c_start.track_id AS frame_tx_track_id
      FROM dpu_events d
      JOIN track t ON t.name = 'frame_tx[0]'
      JOIN counter c_start ON c_start.track_id = t.id
        AND c_start.ts >= d.dpu_ts
        AND c_start.ts < d.dpu_ts + d.dpu_dur
        AND CAST(c_start.value AS INT64) = 1
      LEFT JOIN counter c_end ON c_end.track_id = t.id
        AND c_end.ts > c_start.ts
        AND CAST(c_end.value AS INT64) = 0
      GROUP BY d.event_id, c_start.ts, c_start.track_id;
      
      SELECT
        -- Adapted columns for PipelineStep
        (th.th_start_ts + th.th_dur) as th_end_ts,
        bh.bh_start_ts,
        (bh.bh_start_ts + bh.bh_dur) as bh_end_ts,
        ta.ta_ts as ta_start_ts,
        (ta.ta_ts + ta.ta_dur) as ta_end_ts,
        reader.ir_ts as ir_start_ts,
        (reader.ir_ts + reader.ir_dur) as ir_end_ts,
        dispatch.idp_start_ts as dispatcher_start_ts,
        dispatch.idp_end_ts as dispatcher_end_ts,
        deliver.deliver_ts as deliver_start_ts,
        (deliver.deliver_ts + deliver.deliver_dur) as deliver_end_ts,
        draw_frame.draw_frame_ts as draw_frame_start_ts,
        (draw_frame.draw_frame_ts + draw_frame.draw_frame_dur) as draw_frame_end_ts,
        composite.composite_ts as composite_start_ts,
        dpu.dpu_ts as dpu_start_ts,
        frame_tx.frame_tx_ts as frame_tx_start_ts,
        deliver.grandparent_name as deliver_parent_name,
        
        -- IDs
        th.th_slice_id,
        th.irq_track_id,
        bh.bh_slice_id,
        ta.ta_slice_id,
        reader.input_reader_slice_id,
        dispatch.dispatcher_slice_id,
        deliver.deliver_slice_id,
        draw_frame.draw_frame_slice_id,
        composite.composite_slice_id,
        dpu.dpu_slice_id,
        frame_tx.frame_tx_track_id
      FROM top_half_events th
      JOIN bottom_half_events bh ON th.irq_idx = bh.irq_idx
      JOIN ta_events ta ON bh.in_ts = ta.in_ts
      JOIN reader_events reader ON ((CAST(ta.in_ts + ta.resample_latency_offset AS INT64) / 1000) * 1000) = reader.ktime_ns
      JOIN dispatcher_delivery_map dispatch ON reader.event_id = dispatch.event_id
      JOIN deliver_events deliver ON dispatch.final_deliver_id = deliver.deliver_slice_id
      LEFT JOIN draw_frame_events draw_frame ON deliver.event_id = draw_frame.event_id
      LEFT JOIN composite_events composite ON deliver.event_id = composite.event_id
      LEFT JOIN dpu_events dpu ON composite.event_id = dpu.event_id
      LEFT JOIN frame_tx_events frame_tx ON dpu.event_id = frame_tx.event_id
      ORDER BY th.irq_idx ASC;
    `);

    const steps: PipelineStep[] = [];
    const sliceIds = new Map<string, bigint>();
    let foundFirst = false;

    for (const it = pipeRes.iter({}); it.valid(); it.next()) {
      const thEnd = it.get('th_end_ts');
      const bhStart = it.get('bh_start_ts');
      const bhEnd = it.get('bh_end_ts');
      const taStart = it.get('ta_start_ts');
      const taEnd = it.get('ta_end_ts');
      const irStart = it.get('ir_start_ts');
      const irEnd = it.get('ir_end_ts');
      const dispStart = it.get('dispatcher_start_ts');
      const dispEnd = it.get('dispatcher_end_ts');
      const delStart = it.get('deliver_start_ts');
      const delEnd = it.get('deliver_end_ts');
      const dfStart = it.get('draw_frame_start_ts');
      const dfEnd = it.get('draw_frame_end_ts');
      const compStart = it.get('composite_start_ts');
      const dpuStart = it.get('dpu_start_ts');
      const frameTxStart = it.get('frame_tx_start_ts');
      const delParentName = it.get('deliver_parent_name');

      steps.push({
        th_end_ts: BigInt(thEnd! as number | bigint),
        bh_start_ts: BigInt(bhStart! as number | bigint),
        bh_end_ts: BigInt(bhEnd! as number | bigint),
        ta_start_ts: BigInt(taStart! as number | bigint),
        ta_end_ts: BigInt(taEnd! as number | bigint),
        ir_start_ts: BigInt(irStart! as number | bigint),
        ir_end_ts: BigInt(irEnd! as number | bigint),
        dispatcher_start_ts: BigInt(dispStart! as number | bigint),
        dispatcher_end_ts: BigInt(dispEnd! as number | bigint),
        deliver_start_ts: BigInt(delStart! as number | bigint),
        deliver_end_ts: BigInt(delEnd! as number | bigint),
        draw_frame_start_ts:
          dfStart !== null ? BigInt(dfStart as number | bigint) : undefined,
        draw_frame_end_ts:
          dfEnd !== null ? BigInt(dfEnd as number | bigint) : undefined,
        composite_start_ts:
          compStart !== null ? BigInt(compStart as number | bigint) : undefined,
        dpu_start_ts:
          dpuStart !== null ? BigInt(dpuStart as number | bigint) : undefined,
        frame_tx_start_ts:
          frameTxStart !== null
            ? BigInt(frameTxStart as number | bigint)
            : undefined,
        deliver_parent_name:
          delParentName !== null ? (delParentName as string) : undefined,
      });

      if (!foundFirst && this.isValidRow(it)) {
        foundFirst = true;
        sliceIds.set('th_slice_id', it.get('th_slice_id') as bigint);
        sliceIds.set('irq_track_id', it.get('irq_track_id') as bigint);
        sliceIds.set('bh_slice_id', it.get('bh_slice_id') as bigint);
        sliceIds.set('ta_slice_id', it.get('ta_slice_id') as bigint);
        sliceIds.set(
          'input_reader_slice_id',
          it.get('input_reader_slice_id') as bigint,
        );
        sliceIds.set(
          'dispatcher_slice_id',
          it.get('dispatcher_slice_id') as bigint,
        );
        sliceIds.set('deliver_slice_id', it.get('deliver_slice_id') as bigint);
        sliceIds.set(
          'draw_frame_slice_id',
          it.get('draw_frame_slice_id') as bigint,
        );
        sliceIds.set(
          'composite_slice_id',
          it.get('composite_slice_id') as bigint,
        );
        sliceIds.set('dpu_slice_id', it.get('dpu_slice_id') as bigint);
        sliceIds.set(
          'frame_tx_track_id',
          it.get('frame_tx_track_id') as bigint,
        );
      }
    }
    return {steps, sliceIds};
  }

  private moveTracksToBottom(trace: Trace): void {
    const workspace = trace.workspaces.currentWorkspace;
    // Order based on the pipeline stages
    const orderedKeys = [
      'th_slice_id',
      'irq_track_id',
      'bh_slice_id',
      'ta_slice_id',
      'input_reader_slice_id',
      'dispatcher_slice_id',
      'deliver_slice_id',
      'draw_frame_slice_id',
      'composite_slice_id',
      'dpu_slice_id',
      'frame_tx_track_id',
    ];

    for (const key of orderedKeys) {
      const uri = this.trackUris.get(key);
      if (uri) {
        const track = workspace.getTrackByUri(uri);
        if (track) {
          workspace.addChildLast(track);
        }
      }
    }
  }
}

export default PixelTouchPlugin;
