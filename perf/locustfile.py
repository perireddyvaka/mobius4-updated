import json
import os
import random
import uuid
from typing import Any, Dict, Optional

from locust import HttpUser, LoadTestShape, between, constant_pacing, task


CSE_BASE = os.getenv("CSE_BASE", "Mobius")
APP_ID_PREFIX = os.getenv("APP_ID_PREFIX", "N.tenant")
ORIGINATOR_PREFIX = os.getenv("ORIGINATOR_PREFIX", "S")

# oneM2M response status codes we treat as acceptable for idempotent tests
OK_RSC = {
    2000,  # OK
    2001,  # CREATED
    2002,  # DELETED
    2004,  # UPDATED
    4105,  # already exists (duplicate RN)
}


def _rqi() -> str:
    return str(uuid.uuid4())


class MobiusUser(HttpUser):
    # One node posts at least once per minute (core requirement)
    wait_time = constant_pacing(60)

    def on_start(self):
        self.node_id = f"{self.environment.runner.user_count}-{uuid.uuid4().hex[:8]}"
        self.originator = f"{ORIGINATOR_PREFIX}{uuid.uuid4().hex[:6]}"

        self.ae_rn = f"ae-{self.node_id}"
        self.cnt_rn = "sensor-data"

        self._create_ae()
        self._create_main_container()

    def _headers(self, ty: Optional[int] = None) -> Dict[str, str]:
        headers = {
            "X-M2M-RI": _rqi(),
            "X-M2M-Origin": self.originator,
            "Accept": "application/json",
        }
        if ty is not None:
            headers["Content-Type"] = f"application/json; ty={ty}"
        else:
            headers["Content-Type"] = "application/json"
        return headers

    def _check(self, response, name: str, expected_rsc: Optional[set] = None):
        if expected_rsc is None:
            expected_rsc = OK_RSC

        try:
            body = response.json()
        except Exception:
            response.failure(f"{name}: non-JSON response ({response.status_code})")
            return

        rsc = body.get("rsc")
        if rsc not in expected_rsc:
            response.failure(f"{name}: unexpected rsc={rsc}, status={response.status_code}, body={body}")
        else:
            response.success()

    def _create_ae(self):
        payload = {
            "m2m:ae": {
                "rn": self.ae_rn,
                "api": f"{APP_ID_PREFIX}.sensor.{self.node_id}",
                "rr": True,
                "lbl": ["perf", "locust", "ae"],
            }
        }
        with self.client.post(
            f"/{CSE_BASE}",
            data=json.dumps(payload),
            headers=self._headers(2),
            name="AE_CREATE",
            catch_response=True,
        ) as response:
            self._check(response, "AE_CREATE", expected_rsc={2001, 4105})

    def _create_main_container(self):
        payload = {
            "m2m:cnt": {
                "rn": self.cnt_rn,
                "lbl": ["perf", "locust", "cnt"],
            }
        }
        with self.client.post(
            f"/{CSE_BASE}/{self.ae_rn}",
            data=json.dumps(payload),
            headers=self._headers(3),
            name="CNT_CREATE_MAIN",
            catch_response=True,
        ) as response:
            self._check(response, "CNT_CREATE_MAIN", expected_rsc={2001, 4105})

    @task(60)
    def create_cin_telemetry(self):
        # Main telemetry path: at least 1 post/min/user due to constant_pacing(60)
        payload = {
            "m2m:cin": {
                "con": {
                    "temperature": round(random.uniform(18.0, 38.0), 2),
                    "humidity": random.randint(35, 90),
                    "co2": random.randint(300, 1500),
                    "ts": _rqi(),
                }
            }
        }
        with self.client.post(
            f"/{CSE_BASE}/{self.ae_rn}/{self.cnt_rn}",
            data=json.dumps(payload),
            headers=self._headers(4),
            name="CIN_CREATE_TELEMETRY",
            catch_response=True,
        ) as response:
            self._check(response, "CIN_CREATE_TELEMETRY", expected_rsc={2001})

    @task(15)
    def retrieve_container(self):
        with self.client.get(
            f"/{CSE_BASE}/{self.ae_rn}/{self.cnt_rn}",
            headers=self._headers(),
            name="CNT_RETRIEVE",
            catch_response=True,
        ) as response:
            self._check(response, "CNT_RETRIEVE", expected_rsc={2000})

    @task(10)
    def update_ae_labels(self):
        payload = {
            "m2m:ae": {
                "lbl": ["perf", "locust", "update", str(random.randint(1, 20))]
            }
        }
        with self.client.put(
            f"/{CSE_BASE}/{self.ae_rn}",
            data=json.dumps(payload),
            headers=self._headers(),
            name="AE_UPDATE",
            catch_response=True,
        ) as response:
            self._check(response, "AE_UPDATE", expected_rsc={2004, 2000})

    @task(10)
    def discovery_query(self):
        with self.client.get(
            f"/{CSE_BASE}?fu=1&ty=4&lim=50",
            headers=self._headers(),
            name="DISCOVERY",
            catch_response=True,
        ) as response:
            self._check(response, "DISCOVERY", expected_rsc={2000})

    @task(5)
    def create_delete_temp_container(self):
        temp_rn = f"tmp-{uuid.uuid4().hex[:6]}"
        create_payload = {"m2m:cnt": {"rn": temp_rn}}

        with self.client.post(
            f"/{CSE_BASE}/{self.ae_rn}",
            data=json.dumps(create_payload),
            headers=self._headers(3),
            name="CNT_CREATE_TEMP",
            catch_response=True,
        ) as response:
            self._check(response, "CNT_CREATE_TEMP", expected_rsc={2001})

        with self.client.delete(
            f"/{CSE_BASE}/{self.ae_rn}/{temp_rn}",
            headers=self._headers(),
            name="CNT_DELETE_TEMP",
            catch_response=True,
        ) as response:
            self._check(response, "CNT_DELETE_TEMP", expected_rsc={2002, 2000})


class ThousandNodesShape(LoadTestShape):
    """
    Recommended profile for your scenario:
      - ramp to 1000 users in 10 minutes
      - hold for 30 minutes
      - ramp down in 5 minutes
    """

    stages = [
        {"duration": 600, "users": 1000, "spawn_rate": 5},
        {"duration": 2400, "users": 1000, "spawn_rate": 5},
        {"duration": 2700, "users": 0, "spawn_rate": 10},
    ]

    def tick(self):
        run_time = self.get_run_time()
        for stage in self.stages:
            if run_time < stage["duration"]:
                return stage["users"], stage["spawn_rate"]
        return None
