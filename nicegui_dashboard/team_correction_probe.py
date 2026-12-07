"""Observe actual newly reserved legs changed by a received correction command.

The real navigator is called once. A same-state reference uses copied motion
arrays and the previously applied offset for that one relay; it never advances
the real mission, calls a policy/RF callback, or consumes randomness.
"""
from copy import deepcopy
import math


SOURCE = "native_execution_counterfactual"
EPS = 1e-7


def _kernels(nav):
    found = {}
    for cls in type(nav).__mro__:
        method = vars(cls).get("step")
        namespace = getattr(method, "__globals__", {})
        for name in ("advance", "advance_mission"):
            if name not in found and callable(namespace.get(name)):
                found[name] = namespace[name]
    if set(found) != {"advance", "advance_mission"}:
        raise ValueError("보정 이동을 확인할 원본 이동 함수 계약이 달라졌습니다.")
    return found


class CorrectionExecutionProbe:
    def __init__(self, *, bindings=None):
        self.bindings = bindings
        self.nav = None
        self.now = None
        self.commands = {}
        self.owners = {}
        self.segments = []
        self.receipts = []
        self._sequence = 0

    def attach(self, nav):
        import numpy as np

        if self.nav is not None:
            raise ValueError("보정 이동 관측에 항법 인스턴스가 중복 연결되었습니다.")
        motion = nav.motion
        required = ("start", "end", "elapsed", "age")
        if (not callable(getattr(nav, "run_targets", None)) or
                any(not hasattr(motion, name) for name in required) or
                not callable(getattr(nav, "update", None)) or
                not hasattr(nav.city, "neighbors")):
            raise ValueError("보정 이동을 확인할 항법 실행 상태가 없습니다.")
        self.np, self.nav = np, nav
        self.kernels = self.bindings or _kernels(nav)
        self.previous = np.zeros(len(motion.start) - nav.ns, dtype=np.int32)
        native_update, native_step, native_targets = nav.update, nav.step, nav.run_targets

        def update(now):
            result = native_update(now)
            self.now = round(float(now), 6)
            return result

        def step(offsets):
            if self.now is None:
                raise ValueError("보정 이동의 실제 항법 시각이 없습니다.")
            return self._observe_step(native_step, native_targets, offsets)

        nav.update, nav.step = update, step
        return nav

    def _point(self, when, xy, index):
        nav = self.nav
        heights = getattr(nav, "heights", None)
        height = float(heights[index]) if heights is not None else 50.
        return dict(time_s=round(float(when), 6), x=float(xy[index, 0]),
                    y=float(xy[index, 1]), z=height)

    @staticmethod
    def _append(segment, point):
        if not segment["points"] or segment["points"][-1]["time_s"] != point["time_s"]:
            segment["points"].append(point)
        segment["known_at_s"] = point["time_s"]
        segment["end_s"] = point["time_s"]

    def _at_end(self, xy, velocity, index, target):
        point = self.nav.city.points[int(target)]
        return (bool(self.np.all(self.np.abs(xy[index] - point) < EPS)) and
                bool(self.np.all(self.np.abs(velocity[index]) < EPS)))

    def _finish(self, index, when, xy, *, complete=True):
        segment = self.owners.pop(index)
        self._append(segment, self._point(when, xy, index))
        segment["complete"] = bool(complete)

    def _reference(self, state, goals, held):
        nav = self.nav
        a, b, e, age = (state[name].copy() for name in ("start", "end", "elapsed", "age"))
        targets = goals.copy()
        if held.any():
            targets[held] = b[held]
            self.kernels["advance"](nav.city.points, nav.city.predecessor, a, b, e,
                                    targets, age, nav.ns, .1)
        else:
            self.kernels["advance_mission"](nav.city.points, nav.city.predecessor,
                                            nav.city.neighbors, a, b, e, age,
                                            targets, nav.ns, nav.stalled)
        return a, b

    def _observe_step(self, native_step, native_targets, offsets):
        np, nav, now = self.np, self.nav, self.now
        applied = np.asarray(offsets)
        if applied.shape != self.previous.shape:
            raise ValueError("보정 수신 기록의 중계기 편대가 달라졌습니다.")
        stage = int(nav.stage)
        clearing = bool(getattr(nav, "clearing", False))
        held = (np.asarray(nav.held(), dtype=bool).copy() if callable(getattr(nav, "held", None))
                else np.zeros(len(nav.motion.start), dtype=bool))
        state = {name: getattr(nav.motion, name).copy() for name in ("start", "end", "elapsed", "age")}
        pre_xy, pre_velocity = nav.motion.positions()
        pre_xy, pre_velocity = pre_xy.copy(), pre_velocity.copy()
        # A leg remains owned by its original command until that reserved leg
        # ends, even if a later command arrives while it is airborne.
        for index, segment in list(self.owners.items()):
            if self._at_end(pre_xy, pre_velocity, index, segment["actual_end_node"]):
                self._finish(index, now, pre_xy)
        for index, command in list(self.commands.items()):
            if clearing or stage != command["stage"] or self._at_end(pre_xy, pre_velocity, index, command["target_node"]):
                del self.commands[index]

        current_targets = np.asarray(native_targets(applied)).copy() if not clearing else None
        for relay in np.flatnonzero(applied != self.previous):
            index = int(relay) + nav.ns
            receipt = dict(received_s=now, drone_id=f"uav-{index}",
                           offset_index=int(applied[relay]), previous_offset_index=int(self.previous[relay]),
                           stage=stage)
            self.receipts.append(receipt)
            if not clearing:
                self.commands[index] = dict(receipt, target_node=int(current_targets[index]))
            else:
                self.commands.pop(index, None)
        self.previous = applied.copy()

        references = {}
        for index, command in list(self.commands.items()):
            if current_targets is None or int(current_targets[index]) != command["target_node"]:
                del self.commands[index]
                continue
            if held[index]:
                continue
            previous_offsets = applied.copy()
            previous_offsets[index - nav.ns] = command["previous_offset_index"]
            references[index] = np.asarray(native_targets(previous_offsets)).copy()

        result = native_step(offsets)
        xy, velocity = result
        end_time = round(now + .1, 6)
        motion = nav.motion
        for index, segment in list(self.owners.items()):
            if (int(motion.start[index]), int(motion.end[index])) != tuple(segment["actual_leg"]):
                # Native reservations are not redirected mid-leg. An unexpected
                # transition must not attach another trajectory to this command.
                self._finish(index, now, pre_xy, complete=False)
                continue
            self._append(segment, self._point(end_time, xy, index))
            if self._at_end(xy, velocity, index, segment["actual_end_node"]):
                self._finish(index, end_time, xy)

        for index, reference_goals in references.items():
            if index in self.owners:
                continue
            actual = (int(motion.start[index]), int(motion.end[index]))
            before = (int(state["start"][index]), int(state["end"][index]))
            if actual[0] == actual[1] or actual == before or motion.elapsed[index] > .100001:
                continue
            ra, rb = self._reference(state, reference_goals, held)
            reference = (int(ra[index]), int(rb[index]))
            if actual == reference or actual[1] == reference[1]:
                continue
            command = self.commands[index]
            self._sequence += 1
            segment = dict(id=f"correction-leg-{self._sequence:06d}", source=SOURCE,
                           **command, start_s=now, end_s=end_time, known_at_s=end_time,
                           actual_leg=list(actual), actual_end_node=actual[1],
                           referenceproof=dict(actual_end_node=actual[1], reference_end_node=reference[1],
                                               target_node=command["target_node"],
                                               previous_target_node=int(reference_goals[index])),
                           points=[], complete=False)
            self._append(segment, self._point(now, pre_xy, index))
            self._append(segment, self._point(end_time, xy, index))
            self.segments.append(segment)
            self.owners[index] = segment
            if self._at_end(xy, velocity, index, actual[1]):
                self._finish(index, end_time, xy)
        return result

    def recording(self, end_time_s=None):
        if self.nav is None:
            raise ValueError("보정 이동 관측기가 연결되지 않았습니다.")
        end = None if end_time_s is None else float(end_time_s)
        if end is not None and (not math.isfinite(end) or end < 0):
            raise ValueError("보정 이동 기록의 종료 시각이 올바르지 않습니다.")
        segments = deepcopy(self.segments)
        if end is not None:
            for segment in segments:
                if segment["end_s"] > end + EPS:
                    segment["complete"] = False
                segment["points"] = [p for p in segment["points"] if p["time_s"] <= end + EPS]
                if segment["points"]:
                    segment["end_s"] = segment["known_at_s"] = segment["points"][-1]["time_s"]
            segments = [s for s in segments if len(s["points"]) >= 2]
        return dict(schema_version=1, source=SOURCE, segments=segments,
                    receipts=deepcopy(self.receipts), source_update_s=.1,
                    definition="actual newly reserved legs differing from same-state previous-offset execution; no continuing pre-receipt leg, policy or RF recomputation")
