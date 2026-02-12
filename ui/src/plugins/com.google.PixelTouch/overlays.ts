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

import {TimeScale} from '../../base/time_scale';
import {time} from '../../base/time';
import {Overlay, TrackBounds} from '../../public/track';
import {PipelineStep} from './types';

// Precise Perfetto UI Constants
const TRACK_TOP_MARGIN = 2; // The gap between the track line and the first slice
const SLICE_HEIGHT = 18; // The height of a single slice box
const SLICE_CENTER_OFFSET = TRACK_TOP_MARGIN + SLICE_HEIGHT / 2; // ~11px

export class PixelTouchOverlay implements Overlay {
  constructor(
    private thUri: string,
    private pipelineSteps: PipelineStep[],
    private bhUri: string,
    private taUri: string,
    private irUri: string,
    private dispatcherUri: string,
    private deliverUri: string,
    private drawFrameUri: string,
    private compositeUri: string,
    private dpuUri: string,
    private frameTxUri: string,
    private vsyncs: bigint[],
  ) {}

  render(
    ctx: CanvasRenderingContext2D,
    timescale: TimeScale,
    size: {width: number; height: number},
    tracks: ReadonlyArray<TrackBounds>,
  ): void {
    // Draw VSync lines
    ctx.save();
    ctx.strokeStyle = '#000000'; // Black
    ctx.globalAlpha = 0.3; // Light transparency
    ctx.lineWidth = 1;
    ctx.setLineDash([2, 4]); // Dotted pattern

    ctx.beginPath();
    for (const ts of this.vsyncs) {
      const x = timescale.timeToPx(ts as time);
      // Optimization: skip if out of bounds (assuming vsyncs are sorted)
      if (x < 0) continue;
      if (x > size.width) break;

      ctx.moveTo(x, 0);
      ctx.lineTo(x, size.height);
    }
    ctx.stroke();
    ctx.restore();

    // Pipeline Connections (Red Curves)
    ctx.strokeStyle = '#FF0000';
    ctx.lineWidth = 1.5;

    // Resolve tracks once if possible, or inside loop if dynamic?
    // Tracks passed to render are only the VISIBLE tracks. So we must find them here.
    const thTrack = this.findVisibleTrack(tracks, this.thUri);
    const bhTrack = this.findVisibleTrack(tracks, this.bhUri);
    const taTrack = this.findVisibleTrack(tracks, this.taUri);
    const irTrack = this.findVisibleTrack(tracks, this.irUri);
    const dispatcherTrack = this.findVisibleTrack(tracks, this.dispatcherUri);
    const deliverTrack = this.findVisibleTrack(tracks, this.deliverUri);
    const drawFrameTrack = this.findVisibleTrack(tracks, this.drawFrameUri);
    const compositeTrack = this.findVisibleTrack(tracks, this.compositeUri);
    const dpuTrack = this.findVisibleTrack(tracks, this.dpuUri);
    const frameTxTrack = this.findVisibleTrack(tracks, this.frameTxUri);

    for (const step of this.pipelineSteps) {
      // Helper to get Y coords
      const getSourceY = (track: TrackBounds) =>
        track.verticalBounds.top + SLICE_CENTER_OFFSET;
      const getDestY = (track: TrackBounds) =>
        track.verticalBounds.top + TRACK_TOP_MARGIN;

      // Connection: Top Half -> Bottom Half
      if (thTrack && bhTrack) {
        this.drawCurve(
          ctx,
          timescale,
          step.th_end_ts,
          getSourceY(thTrack),
          step.bh_start_ts,
          getDestY(bhTrack),
        );
      }

      // Connection: Kernel BH -> Touch Algo
      if (bhTrack && taTrack) {
        this.drawCurve(
          ctx,
          timescale,
          step.bh_end_ts,
          getSourceY(bhTrack),
          step.ta_start_ts,
          getDestY(taTrack),
        );
      }

      // Connection: Touch Algo -> InputReader
      if (taTrack && irTrack) {
        this.drawCurve(
          ctx,
          timescale,
          step.ta_end_ts,
          getSourceY(taTrack),
          step.ir_start_ts,
          getDestY(irTrack),
        );
      }

      // Connection: InputReader -> InputDispatcher
      if (irTrack && dispatcherTrack) {
        this.drawCurve(
          ctx,
          timescale,
          step.ir_end_ts,
          getSourceY(irTrack),
          step.dispatcher_start_ts,
          getDestY(dispatcherTrack) + 2 * SLICE_HEIGHT,
        );
      }

      // Connection: InputDispatcher -> DeliverInputEvent
      if (dispatcherTrack && deliverTrack) {
        const isDown = step.deliver_parent_name?.includes(
          'dispatchInputEvent MotionEvent DOWN',
        );
        const offset = isDown ? 1 * SLICE_HEIGHT : 4 * SLICE_HEIGHT;
        this.drawCurve(
          ctx,
          timescale,
          step.dispatcher_end_ts,
          getSourceY(dispatcherTrack) + 2 * SLICE_HEIGHT,
          step.deliver_start_ts,
          getDestY(deliverTrack) + offset,
        );
      }

      // Connection: DeliverInputEvent -> DrawFrame
      if (
        deliverTrack &&
        drawFrameTrack &&
        step.draw_frame_start_ts !== undefined
      ) {
        const isDown = step.deliver_parent_name?.includes(
          'dispatchInputEvent MotionEvent DOWN',
        );
        const offset = isDown ? 1 * SLICE_HEIGHT : 4 * SLICE_HEIGHT;
        this.drawCurve(
          ctx,
          timescale,
          step.deliver_end_ts,
          getSourceY(deliverTrack) + offset,
          step.draw_frame_start_ts,
          getDestY(drawFrameTrack),
        );
      }

      // Connection: DrawFrame -> Composite
      if (
        drawFrameTrack &&
        compositeTrack &&
        step.draw_frame_end_ts !== undefined &&
        step.composite_start_ts !== undefined
      ) {
        this.drawCurve(
          ctx,
          timescale,
          step.draw_frame_end_ts,
          getSourceY(drawFrameTrack),
          step.composite_start_ts,
          getDestY(compositeTrack),
        );
      }

      // Connection: Composite -> DPU
      if (
        compositeTrack &&
        dpuTrack &&
        step.composite_start_ts !== undefined &&
        step.dpu_start_ts !== undefined
      ) {
        this.drawCurve(
          ctx,
          timescale,
          step.composite_start_ts,
          getSourceY(compositeTrack),
          step.dpu_start_ts,
          getDestY(dpuTrack),
        );
      }

      // Connection: DPU -> Frame TX
      if (
        dpuTrack &&
        frameTxTrack &&
        step.dpu_start_ts !== undefined &&
        step.frame_tx_start_ts !== undefined
      ) {
        this.drawCurve(
          ctx,
          timescale,
          step.dpu_start_ts,
          getSourceY(dpuTrack),
          step.frame_tx_start_ts,
          getDestY(frameTxTrack),
        );
      }
    }
  }

  private findVisibleTrack(
    tracks: ReadonlyArray<TrackBounds>,
    uri: string,
  ): TrackBounds | undefined {
    if (!uri) return undefined;
    return tracks.find(
      (t) =>
        t.node.uri === uri ||
        t.node.flatTracksOrdered.some((child) => child.uri === uri),
    );
  }

  private drawCurve(
    ctx: CanvasRenderingContext2D,
    ts: TimeScale,
    t1: bigint,
    y1: number,
    t2: bigint,
    y2: number,
  ) {
    const x1 = ts.timeToPx(t1 as time);
    const x2 = ts.timeToPx(t2 as time);
    const midY = (y1 + y2) / 2;

    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.bezierCurveTo(x1, midY, x2, midY, x2, y2);
    ctx.stroke();

    // Small indicator at the destination
    ctx.fillStyle = ctx.strokeStyle;
    ctx.beginPath();
    ctx.arc(x2, y2, 2, 0, Math.PI * 2);
    ctx.fill();
  }
}
