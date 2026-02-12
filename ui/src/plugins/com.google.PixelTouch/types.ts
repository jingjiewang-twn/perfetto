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

export interface PipelineStep {
  th_end_ts: bigint;
  bh_start_ts: bigint;
  bh_end_ts: bigint;
  ta_start_ts: bigint;
  ta_end_ts: bigint;
  ir_start_ts: bigint;
  ir_end_ts: bigint;
  dispatcher_start_ts: bigint;
  dispatcher_end_ts: bigint;
  deliver_start_ts: bigint;
  deliver_end_ts: bigint;
  draw_frame_start_ts?: bigint;
  draw_frame_end_ts?: bigint;
  composite_start_ts?: bigint;
  dpu_start_ts?: bigint;
  frame_tx_start_ts?: bigint;
  deliver_parent_name?: string;
}
