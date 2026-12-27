#!/usr/bin/env python3
"""Tests for ci-config-reload-check.py: each way to pick up a change, and each gap."""
import importlib.util
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location("guard", os.path.join(HERE, "ci-config-reload-check.py"))
guard = importlib.util.module_from_spec(spec)
spec.loader.exec_module(guard)

failed = 0


def expect(label, docs, problems):
    """`problems`: one fragment per expected problem, in order."""
    global failed
    got = guard.check(docs)[0]
    ok = len(got) == len(problems) and all(p in g for p, g in zip(problems, got))
    print(("PASS  " if ok else "FAIL  ") + label + ("" if ok else f"\n      got {got}"))
    failed += not ok


def cm(name, ns="app"):
    return {"kind": "ConfigMap", "metadata": {"name": name, "namespace": ns}}


def workload(pod, annotations=None, pod_annotations=None, kind="Deployment", ns="app", name="web"):
    return {"kind": kind, "metadata": {"name": name, "namespace": ns, "annotations": annotations},
            "spec": {"template": {"metadata": {"annotations": pod_annotations}, "spec": pod}}}


def volume(name):
    return {"containers": [{"name": "c"}], "volumes": [{"name": "v", "configMap": {"name": name}}]}


GAP = "does not restart it"
NAMED = {guard.NAMED: "settings, other"}

expect("a plain volume is a gap", [cm("settings"), workload(volume("settings"))], [GAP])
expect("env is a gap", [workload({"containers": [{"env": [
    {"name": "A", "valueFrom": {"configMapKeyRef": {"name": "settings", "key": "a"}}}]}]})], [GAP])
expect("envFrom of an init container is a gap", [workload({"initContainers": [
    {"envFrom": [{"configMapRef": {"name": "settings"}}]}], "containers": []})], [GAP])
expect("a projected volume is a gap", [workload({"containers": [], "volumes": [
    {"name": "v", "projected": {"sources": [{"configMap": {"name": "settings"}}]}}]})], [GAP])
expect("a DaemonSet counts", [workload(volume("settings"), kind="DaemonSet")], [GAP])
expect("a Job does not", [workload(volume("settings"), kind="Job")], [])
expect("a Secret does not", [workload({"containers": [], "volumes": [
    {"name": "v", "secret": {"secretName": "s"}}]})], [])

expect("a content hash is enough", [cm("settings-4g6fhd2555"), workload(volume("settings-4g6fhd2555"))], [])
expect("a name that only looks hashed is not", [workload(volume("settings-4g6fhd2555"))], [GAP])
expect("a hashed name in another namespace is not",
       [cm("settings-4g6fhd2555", "else"), workload(volume("settings-4g6fhd2555"))], [GAP])

expect("the auto annotation is enough",
       [workload(volume("settings"), {"reloader.stakater.com/auto": "true"})], [])
expect("the Reloader annotation is enough",
       [workload(volume("settings"), {guard.NAMED: "settings"})], [])
expect("on the pod template too", [workload(volume("settings"), None, {guard.NAMED: "settings"})], [])
expect("also beside a Secret annotation on the workload",
       [workload(volume("settings"), {"secret.reloader.stakater.com/reload": "s"}, {guard.NAMED: "settings"})], [])
expect("but not beside one on the workload that Reloader reads instead",
       [workload(volume("settings"), {"reloader.stakater.com/auto": "false"}, {guard.NAMED: "settings"})], [GAP])
expect("an excluded ConfigMap is a gap", [workload(volume("settings"), {
    "reloader.stakater.com/auto": "true", guard.EXCLUDE: "settings"})], [GAP])
ignoring = cm("settings")
ignoring["metadata"]["annotations"] = {guard.IGNORE: "true"}
expect("a ConfigMap that tells Reloader to ignore it is a gap",
       [ignoring, workload(volume("settings"), {guard.NAMED: "settings"})], [GAP])
expect("a name the pods do not read is reported", [workload(volume("settings"), NAMED)], ["names other"])

(where, exempt), _ = next(iter(guard.EXEMPT.items()))
ns, name = where.split("/")
docs = [workload(volume(exempt), ns=ns, name=name)]
expect("an exempt ConfigMap passes", docs, [])
if guard.check(docs)[1] != {(where, exempt)}:
    failed += 1
    print("FAIL  its exemption is recorded as needed")
expect("for that workload only", [workload(volume(exempt), ns=ns)], [GAP])

sys.exit(1 if failed else 0)
