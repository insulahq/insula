import { describe, it, expect } from 'vitest';
import {
  OOM_EXIT_CODE,
  isOomTermination,
  describeTermination,
  messageIndicatesOom,
  isExpectedSigkill, EVICTED_POD_REASON,
  NODE_SHUTDOWN_POD_REASONS, isReplacedPodRecord } from './container-termination.js';

describe('container-termination', () => {
  describe('isOomTermination', () => {
    // The case that motivated this module. Copied from the real
    // lastState.terminated of the production vmsingle pod,
    // whose kill the kernel logged as "Memory cgroup out of memory".
    // The old `reason === 'OOMKilled'` test returned false for this.
    it('recognises the kubelet reporting a cgroup OOM as reason="Error"', () => {
      const productionVmsingle = { exitCode: 137, reason: 'Error' };
      expect(isOomTermination(productionVmsingle)).toBe(true);
    });

    it('still recognises the explicit reason', () => {
      expect(isOomTermination({ reason: 'OOMKilled', exitCode: 137 })).toBe(true);
      // Reason alone, no exit code — some paths only carry the reason.
      expect(isOomTermination({ reason: 'OOMKilled' })).toBe(true);
    });

    it('recognises a bare SIGKILL exit with no reason at all', () => {
      expect(isOomTermination({ exitCode: OOM_EXIT_CODE })).toBe(true);
    });

    it('does not fire on ordinary failures', () => {
      expect(isOomTermination({ exitCode: 1, reason: 'Error' })).toBe(false);
      expect(isOomTermination({ exitCode: 0, reason: 'Completed' })).toBe(false);
      // 143 is SIGTERM — a graceful stop, not an OOM.
      expect(isOomTermination({ exitCode: 143, reason: 'Error' })).toBe(false);
    });

    it('does not fire on absent state', () => {
      expect(isOomTermination(undefined)).toBe(false);
      expect(isOomTermination(null)).toBe(false);
      expect(isOomTermination({})).toBe(false);
    });
  });

  describe('describeTermination', () => {
    it('upgrades an unexplained SIGKILL to the actionable diagnosis', () => {
      expect(describeTermination({ exitCode: 137, reason: 'Error' })).toBe('OOMKilled');
    });

    it('passes other reasons through unchanged', () => {
      expect(describeTermination({ exitCode: 1, reason: 'Error' })).toBe('Error');
      expect(describeTermination({ exitCode: 0, reason: 'Completed' })).toBe('Completed');
    });

    it('distinguishes "not terminated" from "terminated, reason unknown"', () => {
      // null means there was no termination to describe...
      expect(describeTermination(undefined)).toBeNull();
      // ...and so does a termination carrying neither field, which is
      // correct: there is nothing to report, and callers branch on null.
      expect(describeTermination({})).toBeNull();
      // But an exit code alone IS reportable.
      expect(describeTermination({ exitCode: 137 })).toBe('OOMKilled');
    });
  });

  describe('messageIndicatesOom', () => {
    it('matches both renderings used by the text-only paths', () => {
      expect(messageIndicatesOom('command failed with exit code 137')).toBe(true);
      expect(messageIndicatesOom('container was OOMKilled')).toBe(true);
    });

    it('does not match a different exit code', () => {
      expect(messageIndicatesOom('command failed with exit code 1')).toBe(false);
      expect(messageIndicatesOom('exit code 13')).toBe(false);
    });
  });

  describe('isExpectedSigkill', () => {
    // Copied verbatim from the five pods production reported as OOMs after the
    // reboot. Note deletionTimestamp is ABSENT on every one of them:
    // a node shutdown marks the pod Failed in place, it never deletes it, which
    // is exactly why the old deletionTimestamp-only guard let them through.
    it('recognises a pod the kubelet killed for a node shutdown', () => {
      expect(isExpectedSigkill({ reason: 'Terminated' })).toBe(true);
    });

    it('recognises a pod the kubelet REJECTED because the node was going down', () => {
      expect(isExpectedSigkill({ reason: 'NodeShutdown' })).toBe(true);
    });

    it('still recognises a deleting pod (rollout / scale-down / drain)', () => {
      expect(isExpectedSigkill({ deletionTimestamp: '2026-09-11T12:30:00Z' })).toBe(true);
    });

    it('does NOT fire on a healthy running pod', () => {
      expect(isExpectedSigkill({})).toBe(false);
      expect(isExpectedSigkill(undefined)).toBe(false);
      expect(isExpectedSigkill(null)).toBe(false);
    });

    // The kubelet kills an evicted pod's containers itself, and the eviction is
    // reported as its own event with its cause. On production a disk-pressure
    // eviction came back 2 h later as "SIGKILLed (cause unconfirmed)". A real
    // OOM on an evicted pod is not swallowed: an explicit OOMKilled and a
    // kernel-confirmed kill both still count (memory-events.test.ts).
    it('treats a kubelet eviction as an expected SIGKILL', () => {
      expect(isExpectedSigkill({ reason: 'Evicted' })).toBe(true);
      expect(EVICTED_POD_REASON).toBe('Evicted');
    });

    it('does NOT fire on any other pod-level reason', () => {
      expect(isExpectedSigkill({ reason: 'Completed' })).toBe(false);
      expect(isExpectedSigkill({ reason: 'UnexpectedAdmissionError' })).toBe(false);
    });

    it('exports the reason list it matches on', () => {
      expect([...NODE_SHUTDOWN_POD_REASONS].sort()).toEqual(['NodeShutdown', 'Terminated']);
    });
  });
});

describe('isReplacedPodRecord', () => {
  it('is true for a node-shutdown corpse (Failed in place, no deletionTimestamp)', () => {
    expect(isReplacedPodRecord({ phase: 'Failed', reason: 'Terminated' })).toBe(true);
  });

  it('is true for a completed corpse and for a NodeShutdown rejection', () => {
    expect(isReplacedPodRecord({ phase: 'Succeeded' })).toBe(true);
    expect(isReplacedPodRecord({ phase: 'Failed', reason: 'NodeShutdown' })).toBe(true);
  });

  it('is true for a pod being deleted even while it still reports Running', () => {
    expect(isReplacedPodRecord({ phase: 'Running', deletionTimestamp: '2026-09-11T12:30:00Z' })).toBe(true);
  });

  it('is FALSE for a live pod — including one that is crashing right now', () => {
    expect(isReplacedPodRecord({ phase: 'Running' })).toBe(false);
    expect(isReplacedPodRecord({ phase: 'Pending' })).toBe(false);
    expect(isReplacedPodRecord(undefined)).toBe(false);
  });
});
