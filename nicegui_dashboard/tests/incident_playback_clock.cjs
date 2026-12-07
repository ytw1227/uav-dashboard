const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

(async () => {
    const source = fs.readFileSync(path.join(__dirname, '../vendor/sangam/incident_playback_clock.js'));
    const {incidentRecordTime, createIncidentPlaybackClock} = await import(
        'data:text/javascript;base64,' + source.toString('base64'));
    const near = (actual, expected, message) => assert.ok(Math.abs(actual - expected) < 1e-8,
        `${message}: expected ${expected}, got ${actual}`);

    // Use a deterministic monotonic time and one browser-like batch of RAFs per pump.
    // This checks observable progression, rather than depending on wall-clock sleeps.
    function harness(options = {}) {
        let stamp = 0, nextId = 1, ended = 0;
        const pending = new Map(), frames = [], canceled = [];
        const clock = createIncidentPlaybackClock({time: 10, min: 10, max: 20,
            ...options, now: () => stamp,
            request: callback => {const id = nextId++; pending.set(id, callback); return id;},
            cancel: id => {canceled.push(id); pending.delete(id);},
            onFrame: (visual, record, now) => frames.push({visual, record, now}),
            onEnd: () => ended++,
        });
        return {clock, frames, pending, canceled, get ended() {return ended;},
            at(value) {stamp = value;},
            pump(value) {
                stamp = value;
                const work = [...pending.values()]; pending.clear();
                for (const callback of work) callback(value);
            },
        };
    }

    // Geometry may use intermediate times, but research state cannot round forward.
    for (const boundary of [0, .5, 1, 2517.5, 2534.5]) {
        near(incidentRecordTime(boundary), boundary, 'Exact RF boundary');
        near(incidentRecordTime(boundary + .25), boundary, 'A quarter tick must not expose the next RF frame');
        near(incidentRecordTime(boundary + .49999), boundary, 'A near boundary must still use completed evidence');
    }
    const slow = harness({rate: .25}); slow.clock.start();
    for (let now = 20; now <= 1000; now += 20) slow.pump(now);
    assert.equal(slow.frames.length, 50, 'Slow playback must emit RAF fractions between RF ticks');
    near(slow.clock.snapshot().time, 10.25, 'Quarter-speed elapsed time');
    assert.ok(slow.frames.every(frame => frame.record === 10), 'All 50 smooth frames retain the same RF state');
    assert.ok(new Set(slow.frames.map(frame => frame.visual)).size > 40, 'Low-speed motion cannot collapse to .5-second steps');
    assert.ok(slow.frames.every(frame => frame.record <= frame.visual + 1e-9), 'No future semantic time');
    assert.ok(slow.frames.every((frame, index, rows) => !index || frame.visual > rows[index - 1].visual), 'Visual time advances monotonically');
    slow.pump(2000); near(slow.clock.snapshot().time, 10.5, 'Slow playback reaches the RF boundary');
    near(slow.frames.at(-1).record, 10.5, 'Evidence advances at the boundary');
    slow.clock.stop();

    const paused = harness(); paused.clock.start(); paused.pump(270);
    const visiblePause = paused.clock.snapshot().time;
    near(visiblePause, 10.27, 'Pause starts at a fractional visual position');
    const stale = [...paused.pending.values()][0];
    paused.clock.stop();
    assert.equal(paused.clock.snapshot().running, false);
    assert.equal(paused.pending.size, 0, 'Pause cancels its scheduled RAF');
    const countAtPause = paused.frames.length;
    paused.at(5000); stale(5000); paused.pump(5000);
    near(paused.clock.snapshot().time, visiblePause, 'Paused time cannot advance, even on a canceled callback');
    assert.equal(paused.frames.length, countAtPause, 'A canceled callback cannot emit a frame');
    paused.clock.start(); paused.pump(5100);
    near(paused.clock.snapshot().time, visiblePause + .1, 'Resume excludes the paused wall time');
    paused.clock.stop();

    const rates = harness(); rates.clock.start(); rates.pump(100);
    rates.at(350); rates.clock.setRate(.5);
    near(rates.clock.snapshot().time, 10.35, 'Speed change settles elapsed time at the previous speed');
    rates.pump(550); near(rates.clock.snapshot().time, 10.45, 'New half speed applies only after the change');
    rates.at(650); rates.clock.setRate(2);
    near(rates.clock.snapshot().time, 10.5, 'Second speed change settles the half-speed interval');
    rates.pump(900); near(rates.clock.snapshot().time, 11, 'New double speed is independent of the old anchor');
    for (const invalid of [0, -1, NaN, Infinity]) rates.clock.setRate(invalid);
    assert.equal(rates.clock.snapshot().rate, 2, 'Invalid speed cannot poison the clock');
    rates.clock.stop();

    const hidden = harness(); hidden.clock.start(); hidden.pump(100);
    const beforeHidden = hidden.clock.snapshot().time, beforeHiddenFrames = hidden.frames.length;
    hidden.at(150); hidden.clock.suspend(true);
    hidden.pump(10000); hidden.pump(20000);
    near(hidden.clock.snapshot().time, beforeHidden, 'Hidden RAF delivery does not advance flight time');
    assert.equal(hidden.frames.length, beforeHiddenFrames, 'Hidden playback emits no visual frames');
    hidden.clock.setRate(2);
    hidden.at(30000); hidden.clock.suspend(false); hidden.pump(30016);
    near(hidden.clock.snapshot().time, beforeHidden + .032, 'Resume has no hidden-tab catch-up, including rate changes');
    hidden.clock.stop();
    // Browsers may deliver no RAF at all while hidden. Resuming must still re-anchor.
    const sleeping = harness(); sleeping.clock.start(); sleeping.pump(100);
    sleeping.clock.suspend(true); sleeping.at(60000); sleeping.clock.suspend(false); sleeping.pump(60020);
    near(sleeping.clock.snapshot().time, 10.12, 'A wholly suspended RAF queue cannot jump on visibility return');
    sleeping.clock.stop();

    const seek = harness(); seek.clock.start(); seek.clock.start();
    assert.equal(seek.pending.size, 1, 'Repeated start cannot create competing RAF clocks');
    seek.pump(250); seek.at(500); seek.clock.seek(12.5);
    near(seek.clock.snapshot().time, 12.5, 'Seek replaces the fractional cursor');
    seek.pump(750); near(seek.clock.snapshot().time, 12.75, 'Running seek discards its previous elapsed-time anchor');
    seek.at(800); seek.clock.seek(10.5); seek.pump(900);
    near(seek.clock.snapshot().time, 10.6, 'Rewinding does not retain time from the future');
    seek.clock.stop(); seek.clock.seek(-100);
    near(seek.clock.snapshot().time, 10, 'Seek clamps to the left observation boundary');
    seek.clock.seek(999); near(seek.clock.snapshot().time, 20, 'Seek clamps to the right observation boundary');
    seek.clock.seek(12.25);
    near(seek.clock.snapshot().recordTime, 12, 'A paused fractional cursor still cannot expose future evidence');
    assert.equal(seek.pending.size, 0, 'Paused seek never starts a background RAF');

    const end = harness({max: 11, rate: 2}); end.clock.start(); end.pump(300); end.pump(600);
    near(end.clock.snapshot().time, 11, 'Playback clamps exactly to the observation end');
    assert.equal(end.frames.at(-1).visual, 11, 'The exact final position is emitted');
    assert.equal(end.frames.at(-1).record, 11, 'Final evidence ends on the same RF tick');
    assert.equal(end.clock.snapshot().running, false, 'Reaching the end stops playback');
    assert.equal(end.pending.size, 0, 'End leaves no scheduled animation callback');
    assert.equal(end.ended, 1, 'The end callback fires once');
    end.pump(10000); end.clock.stop();
    assert.equal(end.ended, 1, 'A stopped or already-ended clock cannot finish again');

    console.log('PASS incident playback clock: causal RF flooring; low-speed continuous fractions; pause/resume; rate settlement; hidden freeze; seek/rewind; canceled RAF; exact end');
})().catch(error => {console.error(error); process.exitCode = 1;});
