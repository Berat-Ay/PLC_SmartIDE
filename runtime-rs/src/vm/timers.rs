//! IEC 61131-3 / Siemens S7 Timer, Counter, and Edge state machines.
//! Exact semantic mirror of `S7BinaryMemory.ts` during RUN, using per-scan `dt_ms`
//! so wall-clock time spent in STOP does not advance running timers.

#[derive(Debug, Clone, Copy, Default)]
pub struct TimerState {
    pub input: bool,
    pub q: bool,
    pub pt_ms: u64,
    pub et_ms: u64,
    pub running: bool,
}

impl TimerState {
    pub fn update_ton(&mut self, rlo_in: bool, pt_ms: u64, dt_ms: u64) -> bool {
        self.pt_ms = pt_ms;
        if rlo_in {
            self.input = true;
            if !self.running {
                self.running = true;
                self.et_ms = 0;
                self.q = false;
            } else {
                self.et_ms = self.et_ms.saturating_add(dt_ms).min(self.pt_ms);
                self.q = self.et_ms >= self.pt_ms;
            }
        } else {
            self.input = false;
            self.running = false;
            self.et_ms = 0;
            self.q = false;
        }
        self.q
    }

    pub fn update_tof(&mut self, rlo_in: bool, pt_ms: u64, dt_ms: u64) -> bool {
        self.pt_ms = pt_ms;
        if rlo_in {
            self.input = true;
            self.running = false;
            self.et_ms = 0;
            self.q = true;
        } else if self.q {
            self.input = false;
            if !self.running {
                self.running = true;
                self.et_ms = 0;
            } else {
                self.et_ms = self.et_ms.saturating_add(dt_ms).min(self.pt_ms);
                if self.et_ms >= self.pt_ms {
                    self.q = false;
                    self.running = false;
                }
            }
        } else {
            self.input = false;
            self.running = false;
            self.et_ms = 0;
            self.q = false;
        }
        self.q
    }

    pub fn update_tp(&mut self, rlo_in: bool, pt_ms: u64, dt_ms: u64) -> bool {
        self.pt_ms = pt_ms;
        let rising_edge = rlo_in && !self.input;
        self.input = rlo_in;

        if self.running {
            self.et_ms = self.et_ms.saturating_add(dt_ms).min(self.pt_ms);
            if self.et_ms >= self.pt_ms {
                self.q = false;
                self.running = false;
            }
        } else if rising_edge {
            self.running = true;
            self.et_ms = 0;
            self.q = true;
        } else {
            self.q = false;
            if !rlo_in {
                self.et_ms = 0;
            }
        }
        self.q
    }
}

#[derive(Debug, Clone, Copy, Default)]
pub struct CounterState {
    pub pv: i32,
    pub cv: i32,
    pub qu: bool,
    pub qd: bool,
    pub prev_cu: bool,
    pub prev_cd: bool,
}

impl CounterState {
    pub fn update_ctu(&mut self, cu_rlo: bool, reset: bool, pv: i32) -> bool {
        self.pv = pv;
        if reset {
            self.cv = 0;
            self.qu = false;
            self.qd = true;
        } else {
            if !self.prev_cu && cu_rlo && self.cv < 32_767 {
                self.cv += 1;
            }
            self.qu = self.cv >= self.pv;
            self.qd = self.cv <= 0;
        }
        self.prev_cu = cu_rlo;
        self.qu
    }

    pub fn update_ctd(&mut self, cd_rlo: bool, load: bool, pv: i32) -> bool {
        self.pv = pv;
        if load {
            self.cv = pv;
            self.qd = self.cv <= 0;
            self.qu = self.cv >= self.pv;
        } else {
            if !self.prev_cd && cd_rlo && self.cv > 0 {
                self.cv -= 1;
            }
            self.qd = self.cv <= 0;
            self.qu = self.cv >= self.pv;
        }
        self.prev_cd = cd_rlo;
        self.qd
    }

    pub fn update_ctud(
        &mut self,
        cu_rlo: bool,
        cd_rlo: bool,
        reset: bool,
        load: bool,
        pv: i32,
    ) -> bool {
        self.pv = pv;
        if reset {
            self.cv = 0;
            self.qu = false;
            self.qd = true;
        } else if load {
            self.cv = pv;
            self.qu = self.cv >= self.pv;
            self.qd = self.cv <= 0;
        } else {
            if !self.prev_cu && cu_rlo && self.cv < 32_767 {
                self.cv += 1;
            }
            if !self.prev_cd && cd_rlo && self.cv > 0 {
                self.cv -= 1;
            }
            self.qu = self.cv >= self.pv;
            self.qd = self.cv <= 0;
        }
        self.prev_cu = cu_rlo;
        self.prev_cd = cd_rlo;
        self.qu
    }
}

#[derive(Debug, Clone, Copy, Default)]
pub struct EdgeState {
    pub prev: bool,
}

impl EdgeState {
    pub fn p_trig(&mut self, clk: bool) -> bool {
        let out = !self.prev && clk;
        self.prev = clk;
        out
    }

    pub fn n_trig(&mut self, clk: bool) -> bool {
        let out = self.prev && !clk;
        self.prev = clk;
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ton_accumulates_dt_ms_and_does_not_count_stopped_wall_time() {
        let mut t = TimerState::default();
        assert!(!t.update_ton(true, 100, 10));
        assert_eq!(t.et_ms, 0);

        assert!(!t.update_ton(true, 100, 40));
        assert_eq!(t.et_ms, 40);

        // Simulated STOP -> wait 10s -> RUN: first RUN cycle passes dt_ms = 0.
        assert!(!t.update_ton(true, 100, 0));
        assert_eq!(t.et_ms, 40);
        assert!(!t.q);

        assert!(t.update_ton(true, 100, 60));
        assert_eq!(t.et_ms, 100);
        assert!(t.q);
    }
}
