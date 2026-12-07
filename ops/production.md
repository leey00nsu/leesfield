# Production worker 운영

## Coolify 배포와 시작

Node.js 서버가 시작될 때 instrumentation이 환경·큐 schema를 확인하고 공통 작업 큐 supervisor를 한 번만 시작한다. generation·서버 편집·assistant·파일 정리는 같은 runner를 사용한다. Edge runtime과 production build에서는 시작하지 않으며 기존 worker 진입점은 singleton 호환 wrapper다.

Production은 Coolify의 `main` branch Auto Deploy와 Nixpacks build pack을 사용한다. repository root의 `nixpacks.toml`이 production start 명령과 health probe에 필요한 package를 정의한다. GitHub Actions 성공 여부는 현재 Coolify webhook 배포의 선행 조건이 아니다.

배포 시에는 다음 순서를 사용한다.

1. 유효한 production 환경변수와 PostgreSQL 연결을 준비한다.
2. Coolify가 repository를 Nixpacks로 build한다.
3. 새 컨테이너의 Nixpacks start 명령이 `pnpm release:migrate`로 환경 확인·Prisma 생성·migration과 history trigram index 생성을 실행한다. 실패하면 `&&` 뒤의 서버를 시작하지 않는다. index는 Prisma transaction 밖에서 `CREATE INDEX CONCURRENTLY`로 생성한다.
4. `pnpm queue:bootstrap`이 최초 큐의 대기 작업 연결·검사·활성화를 완료한다. 이미 활성화된 큐는 runtime 한 행만 읽고 그대로 사용한다. 실패하면 서버를 시작하지 않는다.
5. 준비 성공 후 `pnpm start`로 Node 서버를 시작한다.
6. Coolify가 `/api/health/ready`의 200을 확인한 뒤 새 컨테이너에 트래픽을 보낸다.

Coolify pre-deployment command는 교체 전의 현재 컨테이너에서 실행되므로 새 source에 추가된 migration의 정본으로 사용하지 않는다. post-deployment command는 배포 성공 기록 뒤에 실행되므로 migration gate로 사용하지 않는다. 현재 start 단계 방식은 단일 replica 운영을 전제로 한다. replica를 늘리기 전에는 migration과 concurrent index 생성을 한 번만 수행하는 별도 release runner를 검토한다.

## Nixpacks image와 종료

Nixpacks는 repository의 manifest와 lockfile로 install/build/start plan을 만들고 Coolify가 생성된 image를 실행한다. `nixpacks.toml`은 영상 Stitch/Trim worker가 사용하는 `ffmpeg`와 `ffprobe`도 설치한다. `.dockerignore`는 `.env`, build output, backup 등 불필요하거나 민감한 파일을 build context에서 제외한다. `docker-compose.yml`은 로컬 PostgreSQL 용도이며 production application 배포에는 사용하지 않는다.

영상 작업 접수 전에 두 실행 파일의 `-version`을 확인한다. 누락되면 `PROCESSOR_UNAVAILABLE`을 반환한다. 배포 후 영상 노드가 이 오류를 보이면 컨테이너 안에서 `ffmpeg -version`과 `ffprobe -version`을 확인하고 Nixpacks setup을 다시 빌드한다. 서버는 입력 자산을 owner 범위로 조회한 뒤 public URL만 DNS 고정·redirect 검증을 거쳐 가져온다. 영상 입력 한 개 500 MiB, 오디오 100 MiB, 합계 600 MiB, Stitch 클립 20개, 출력 500 MiB, 작업 12분, 임시 파일 2 GiB를 상한으로 둔다. 작업 완료·실패 후 임시 파일을 지우고, 업로드 뒤 DB 연결이 실패하면 cleanup ledger로 정리한다.

Coolify의 stop grace period는 35초로 설정한다. `SIGTERM` 이후 worker drain 상한은 25초이므로 강제 종료 전에 10초의 여유가 있다. readiness health check는 interval 10초, timeout 3초, retries 6회, start period 120초와 `/api/health/ready`를 사용한다. Nixpacks setup에 포함한 `wget`이 Coolify의 컨테이너 내부 HTTP probe를 실행한다.

배포가 실패했을 때 이전 image로 rollback할 수 있는지는 적용된 schema가 이전 코드와 호환되는지 먼저 판단한다. 적용된 migration을 수정하거나 down migration으로 되돌리지 않는다. 호환되지 않으면 forward-fix 또는 사전에 검증한 DB snapshot 복원을 선택한다.

`ops/nginx.conf.example`은 TLS를 종료하는 단일 reverse proxy 예제다. Nginx가 `X-Forwarded-For`를 `$remote_addr`로 덮어쓸 때만 `TRUST_PROXY_HEADERS=true`와 `TRUSTED_PROXY_HOPS=1`을 사용한다. 직접 app port를 공개하지 않고, client body 64 MiB, 일반 response 120초, SSE 경로 buffering off·45초 read timeout을 적용한다. 실제 인증서, upstream 주소, 방화벽과 load balancer 설정은 배포 환경에서 확인해야 한다.

## DB backup과 격리 restore

PostgreSQL client 도구가 설치된 release/maintenance host에서 custom-format dump를 만든다. script는 URL을 process argument나 log에 넣지 않고 `PGHOST`/`PGPORT`/`PGUSER`/`PGDATABASE`/`PGPASSWORD` 환경으로 `pg_dump`와 `pg_restore`를 호출한다. output은 임시 파일에 쓴 뒤 mode 0600으로 원자적으로 이동한다.
각 PostgreSQL tool process는 기본 30분 상한을 가지며 초과 시 종료되고 작업은 실패 처리된다.

```sh
BACKUP_FILE=./backups/leesfield-$(date -u +%Y%m%dT%H%M%SZ).dump \
  pnpm db:backup

RESTORE_TARGET=isolated \
RESTORE_CONFIRM=YES \
RESTORE_DATABASE_URL='postgresql://restore_user:<secret>@restore-db:5432/leesfield_restore' \
  pnpm db:restore -- --backup ./backups/leesfield-<timestamp>.dump

RESTORE_TARGET=isolated \
RESTORE_CONFIRM=YES \
RESTORE_DATABASE_URL='postgresql://restore_user:<secret>@restore-db:5432/leesfield_restore' \
  pnpm db:verify-restore
```

`db:restore`는 `RESTORE_TARGET=isolated`, `RESTORE_CONFIRM=YES`와 별도 `RESTORE_DATABASE_URL`이 없으면 중단하며 `DATABASE_URL`을 restore 대상으로 사용하지 않는다. source와 같은 host/port/database도 거부한다. 기본 restore는 빈 격리 DB를 전제로 하고, 기존 object를 지우는 `--clean`은 `RESTORE_ALLOW_CLEAN=YES`를 추가로 요구한다. 이 명령은 운영 DB 복원을 지원하지 않으므로 실제 production 복원은 승인된 DBA 절차와 별도 보호된 snapshot으로 수행한다.

`db:verify-restore`는 복원 대상의 `GenerationGraph`, `MediaAsset`, 세 generation table과 `MediaCleanupTask`의 row count를 조회한다. row count와 참조 무결성 확인 결과를 backup artifact의 commit/시각과 함께 보관한다. 현재 저장소에는 백업 scheduler나 Leemage object backup을 자동 구성하지 않는다. DB dump와 원격 media asset backup/versioning/retention은 별도 운영 책임이다.

Migration 실패는 release 단계의 non-zero 결과로 중단한다. 이미 적용된 migration을 수정하거나 down migration으로 되돌리지 않는다. 호환 가능한 이전 image로 drain/재기동할 수 없는 schema 변경이면 사전 snapshot을 격리 restore로 검증하고, 문제가 생겼을 때는 보존된 DB snapshot 복원 또는 forward-fix를 승인된 절차로 선택한다.

substring history 검색은 `pg_trgm`과 image/video/audio의 prompt/modelKey GIN index를 사용한다. `pnpm db:migrate:deploy`만 직접 실행하면 extension까지만 적용되므로 production release에서는 반드시 `pnpm release:migrate`를 사용한다. concurrent index 단계가 lock timeout 또는 statement timeout으로 실패하면 app 배포를 중단하고 같은 명령을 재실행한다. 향후 큰 table의 backfill과 index 생성도 단일 migration transaction에 넣지 않고, nullable schema 추가 → bounded backfill → constraint/index 전환으로 나눈다.

현재 코드만으로 확인되는 RPO/RTO는 없다. 운영자는 DB backup 주기·보존기간·암호화·접근권한·복원 담당자와 목표 RPO/RTO를 배포 전에 정하고, 격리 restore 소요시간과 실제 asset 복구 범위를 측정해 이 문서의 release 기록에 남겨야 한다.

## 공통 큐 자동 준비와 재배포

Nixpacks start는 `pnpm release:migrate && pnpm queue:bootstrap && pnpm start`다. 최초 전환은 기존 앱 서버가 꺼져 있고 처리 중 작업이0개인 상태를 전제로 한다. 구 서버 종료 증빙·세션 검사·기존 active 복구 이관을 요구하지 않는다.

| DB의 현재 큐 상태 | 배포 시작 동작 |
| --- | --- |
| 최초 paused·epoch1·사용 이력 없음 | 실행 대기 작업을100개씩 연결 → 정합성 검사 → 활성화·epoch 증가 → 앱 시작 |
| 이미 shared·검증 완료 | runtime 한 행만 읽고 앱 시작. active가 있어도 idle 검사·이관·epoch 변경 없음 |
| 사용 후 paused | QUEUE_BOOTSTRAP_OPERATOR_PAUSED로 실패. 운영자가 중지한 큐를 배포가 자동 재개하지 않음 |
| 불명확/모순된 상태 또는 준비 실패 | non-zero로 서버 시작 중단. 안전한 오류·단계를 확인하고 원인 수정 후 재배포 |

최초 준비는 cursor·source identity와 기존 epoch fencing을 사용한다. 두 시작 프로세스가 경합해도 먼저 끝난 활성화로 수렴하며, 중간 종료·실패 뒤 재실행은 커밋한 batch부터 이어간다. 전체 준비 deadline은90초이고 DB connect2초/query5초/lock2초 제한을 유지한다. deadline 시 연결을 종료해 진행 중 transaction을 rollback하며 이미 커밋한 진행 위치는 보존한다. 대량 기록으로 제한을 넘기면 원인/진행 위치를 확인하고 재배포하거나 아래 수동 도구로 같은 전환을 이어갈 수 있다. health start period는 migration·준비·서버 시작에 필요한 시간을 포함하도록 실제 배포에서 확인한다.

pending을 일반 큐에 연결하고 cleanup uploading/linked는 ledger만 보존하며 실행 QueueJob을 만들지 않는다. 만료 uploading은 앱 maintenance가 멱등 등록한다. 완료·취소·실패 생성 이력은 실행하지 않으며 failed cleanup은 terminal DLQ로 보관한다. 예상 밖 최초 processing/uploading은 TRANSITION_EXPECTED_IDLE로 중단한다. 준비 도구는 DB 작업만 수행하고 provider 제출·물리 파일 삭제를 하지 않는다. 정상 최초 배포에서는 수동 전환 명령이 필요 없다.

운영 점검/명시적 복구에는 기존 queue:transition을 사용한다. status에서 실제 epoch를 읽고 사용한다. 아래1은 최초 상태의 예시이며 사용 후 운영 중지의 epoch로 그대로 복사하지 않는다.

```sh
pnpm queue:transition status
pnpm queue:transition backfill --expected-epoch=1
# backfillComplete=true가 될 때까지 반복
pnpm queue:transition check --expected-epoch=1
pnpm queue:transition activate --expected-epoch=1
```

중단은 현재 epoch로 pause를 실행해 새 선점을 막는다. 기존 실행권의 epoch는 유지해 drain을 허용하며 운영자가 명시적으로 재개하기 전 check가 미종료 attempt0개를 요구한다. 구 버전 rollback-check는 새 QueueJob/운영 이력·source 변경·shared 전환이 없는 최초 상태에서만 통과한다. 새 이력이 생긴 뒤에는 forward-fix하며 자동 down migration·이력 삭제·구 바이너리 재시작을 제공하지 않는다.

### DB 영속성과 워커 수명

앱과 별도 PostgreSQL 리소스의 동일 DATABASE_URL·영구 볼륨을 유지한다. 앱 컨테이너를 교체해도 QueueJob·Attempt·Group·Reservation·DLQ·AdminAction은 DB에 남는다. 배포 시작 명령은 DB/volume을 재생성하거나 큐를 비우지 않는다. 영구 볼륨은 backup을 대체하지 않으며 실제 DB 리소스의 volume/연결/backup은 운영 환경에서 확인한다.

실제 워커는 앱 프로세스 안에서 실행되어 앱 종료 시 함께 종료된다. 새 워커는 DB의 대기 작업을 다시 발견한다. 종료 시 최대25초 drain하고 이후 만료된 실행권은 기존 정책으로 복구한다. 결과 불명확 원격 실행은 reconciliation DLQ·uncertain 예약으로 유지하며 새 유료 요청을 자동 제출하지 않는다. 웹 배포 동안 긴 실행까지 계속 유지해야 한다면 같은 PostgreSQL을 사용하는 별도 워커 프로세스/컨테이너가 대안이다. 큐 기록 보존만을 위해 별도 broker를 추가할 필요는 없다.

## 보안 감사와 로컬 검증

개발 중에는 `pnpm verify:quick`으로 HEAD 대비 미커밋 변경의 관련 단위/UI 검사·타입·대상 lint를 실행한다. 파일 경로를 인자로 주거나 `--since <ref>`로 비교 기준을 정하고, `--plan --json`으로 선택을 확인할 수 있다. 범위가 넓거나 불확실하면 단위/UI와 lint 전체로 확대한다. 관련 검사 없음·변경 없음은 실행 성공과 구분하며, 결과는 `.next/verification/last-quick.json`에 남긴다. 이 경로는 DB·빌드·E2E·보안 등을 포함한 공식 완료 검증을 대체하지 않는다.

`.github/workflows/production-security.yml`은 dependency 또는 workflow 변경과 매주 schedule에서 `pnpm security:production`을 실행한다. 이 workflow는 알려진 production dependency 취약점을 알리는 감사 신호이며 Coolify Auto Deploy를 차단하는 gate가 아니다. 프로젝트 lockfile은 source-map-js를1.2.2로 고정해 indexed source-map offset의 event-loop DoS(GHSA-68fv-2mgg-jv7q) 패치를 포함한다. 의존성 override를 갱신하거나 제거할 때는 실제 설치 버전과 production audit 및 build를 함께 확인한다.

Feature 완료 검증은 `pnpm verify`가 변경 범위에 맞게 선택하며, 로컬 전체 회귀는 `pnpm verify:full`, 실제 저장소까지 포함한 릴리스 전 검증은 `pnpm verify:release`를 실행한다. 일반 테스트·typecheck·lint·build·보안·격리 DB·의존성·라이선스는 기본 검사이고 UI/전체 검증에는 브라우저 컴포넌트·Storybook이, full/release에는 확장을 포함한 전체 브라우저가 추가된다. 릴리스 검증은 새 production 핵심 흐름도 실행한다. 실제 Leemage 계약은 저장소 연결부/SDK·관련 의존 변경 또는 release에서 별도로 필수 실행한다. production integration script는 호출자가 가진 `DATABASE_URL`을 사용하지 않고 1 GiB tmpfs의 PostgreSQL 16 컨테이너를 만들며 migration과 전체 테스트가 끝나면 `--rm` 컨테이너를 stop한다. Docker나 PostgreSQL image를 사용할 수 없는 환경에서는 통합 검사를 성공으로 건너뛰지 않는다.

공식 검증은 설치 패키지를 읽기 전에 현재 checkout에서 `pnpm install --frozen-lockfile --prefer-offline --prod=false`를 한 번 실행한다. 기존 store와 정상 설치를 재사용하며 lockfile을 갱신하지 않는다. 준비 실패·필수 패키지 누락·선언 변경은 후속 검사 전에 실패한다. `verify:plan`은 설치하지 않으며 준비가 부족하면 오류로 알린다. 직접 실행하는 test/typecheck/build와 개발용 quick은 이 준비 단계를 자동 실행하지 않는다.

pre-push는 `pnpm verify:push`에 Git의 ref 입력을 전달한다. 실제 remote/local commit 차이를 기존 정책에 적용하며 main 자체와 비교하지 않는다. 여러 ref의 변경은 합치고 새 ref·알 수 없는 remote는 전체 정책으로 확대한다. 검사 대상이 현재 HEAD와 다르거나 미커밋 변경이 있으면 중단한다. 삭제만 보내는 경우는 검사 통과와 구분한다. 이 명령을 수동 호출할 때도 실제 hook 형식의 stdin이 필요하다.

로컬 통합은 Feature의 `pnpm verify` 성공과 별도로 실제 main에서 `pnpm verify:post-merge`를 실행한다. 이 경로는 준비·typecheck·production build만 확인하고 전체 E2E를 반복하지 않는다. 실패하면 현재 통합 도구가 `git reset --keep`으로 통합 전 main에 복귀하며 Feature 브랜치/작업 공간과 실패 기록을 남긴다. 파일·커밋이 검사 중 바뀌었거나 복귀가 실패하면 상태를 보존하고 중단한다. 완료/cleanup으로 넘어가지 않고 반환된 workflow 복구 단계를 따른다. 로컬 통합은 원격 push나 Coolify 배포를 수행하지 않는다.

실행 위치·commit/tree·선언 hash·도구/패키지 버전·준비 및 검사 exit/time은 `.next/verification`에 남는다. Feature는 `last-run.json`, push는 `last-push-run.json`, main은 `last-post-merge-run.json`으로 구분한다. 최종 main 검사의 command/cwd/targetSha/exit은 통합 receipt의 `postMergeVerification`에서도 확인한다.

검증 실행기는 Prisma 생성과 타입 검사를 먼저 마친다. 정상 환경은 일반 테스트·lint·보안·격리 DB·의존성·라이선스를 함께 실행하고, 메모리 제약 환경은 unit2worker를 독립 배치로 먼저 실행한다. DB suite 내부는1개 작업자로 순차 실행하며, build와 후속 검사는 이 그룹이 모두 종료된 뒤 시작한다. 실패·중단은 같은 그룹에 전파하고 각 결과를 보존한다. `.next/verification/last-run.json`의 durationMs는 실제 경과시간이며 summedCheckDurationMs는 겹친 명령별 시간의 합이다.

스페이스의 일상/PR 검증은 `pnpm e2e:spaces:core`, 확장 회귀와 배포 전 검증은 `pnpm e2e:spaces:isolated` 또는 `pnpm verify:release`를 사용한다. `verify`도 핵심 E2E를 선택하며, 명시적 full/release·삭제·불확실한 영향 범위에서는 확장을 포함한다. `verify:plan`의 browser.tier와 selected/total로 실제 범위를 확인한다. 매 실행마다 현재 소스를 별도 임시 작업 공간에 복사하고 독립 Next 컴파일 공간·새 PostgreSQL·로컬 파일 저장소를 사용한다. 패키지만 공유하고 원본 `.env`·`next-env.d.ts`·빌드 산출물을 복사하지 않으며 생성 타입/설정은 임시 공간 안에 남긴다. 사용자 개발 서버를 종료하거나 이전 검사 캐시를 지울 필요가 없다. 별도 소유자의 준비용 스페이스에서 실제 canvas·설정 준비까지 확인한 뒤 병렬 사례를 시작하며, API200만으로 편집기 준비를 판단하지 않는다. 준비용 세션이 미디어 편집, 생성·어시스턴트 실행 접수, Space 복사 및 출력 조회 라우트의 OPTIONS 응답과 허용 메서드를 확인한 뒤 워커를 시작한다. 실제 요청, 파일 처리와 저장 검증은 브라우저 시나리오가 수행한다. 준비용 graph/browser를 정리하고 readiness.json과 metrics.json의 editorReadiness에 라우트 준비 결과와 시간을 기록한다. 종료·실패·중단 시 임시 자원을 정리하고 보고서는 `.next/spaces-e2e/<run>/`에 보존한다. 실패 보고서의 `hmr-diagnostics`와 `hmr-counters`에서 재탐색·restart·강제 새로고침을 구분한다. timeout 증가·worker 축소·재실행으로 통과시키기 전에 원인을 확인한다.

일반 브라우저의 저장소와 검사 전용 어시스턴트 provider 연결을 격리 프로세스에서 제공한다. 어시스턴트의 앱 API·admission·공통 큐·결과 저장/재진입과 실제 로그인/소유권 경계를 확인한다. 유료 provider의 지정 HTTP 소켓만 로컬 응답으로 연결하며 임시 계정·credential 키를 실행별로 생성한다. 앱 API·큐·실제 파일 검사·FFmpeg와 디코딩은 실행하며 운영 인증·URL/DNS 보안 정책을 완화하지 않는다. 로컬 파일은 실행별로 격리하고 이미지 변환은 기존 Next의 sharp를 사용한다. 정상 상태의 기본 브라우저 작업자는4개이며 `SPACES_E2E_WORKERS=2 pnpm e2e:spaces:isolated` 또는 `--workers=2`로 조절한다(허용1~4). DB 검사는1개 작업자로 실행하며 브라우저의 native clipboard 잠금도 유지한다. metrics.json에는 범위 hash·작업자·저장소 모드·환경·단계/사례별 시간·저장소 호출/대기·HMR/클립보드 진단을 기록하며 키·세션·파일 내용은 제외한다.

검사 보고서의 `resources`는 실행 프로세스 트리의 CPU/RSS와 호스트 load를 약1초 간격으로 기록한다. 명령 인자·환경·PID는 보관하지 않는다. RSS는 공유 페이지를 중복 계산할 수 있고 CPU는 프로세스 수명 평균이다. Docker VM과 다른 앱은 프로세스 합계에서 빠지며 호스트 load에는 포함된다. macOS는 메모리 압력과 swap 사용량, Linux는 memory PSI를 지원될 때 추가 기록한다. OS 미지원/조회 실패는 별도 상태이며 thermal은 측정하지 않는다. 특정 앱이나 시간 편차의 원인은 이 표본만으로 단정하지 않는다. OS 미지원/표본 실패는 0과 구분한다.

일반 브라우저 회귀는 시작 시 또는 같은 공식 실행에서 macOS warning/critical이나 Linux memory full-stall을 관측하면2개, 그 외에는4개 worker를 기본 선택한다. 시작 시와 같은 공식 검증의 이전 단계에서 관측한 경고를 반영해 선택을 고정하고 이유·OS 표본을 기록한다. 과거 실행의 상태는 재사용하지 않는다. `SPACES_E2E_WORKERS=1~4` 또는 Playwright worker 옵션으로 명시할 수 있으며 실제 저장소 계약은1개다. 검사 개수·제품 DB 예산·재시도0은 유지한다. 로컬 파일 fixture는 응답 후 연결을 닫아 idle 소켓 재사용을 피한다.

`pnpm test:browser`는 실제 Chrome에서 공용 탭과 상세창의 키보드·배치·미저장 확인을 검사한다. 전체 앱/DB 없이 실제 편집기의 설정·포트·모델·미디어·clipboard 행렬도 검사한다. 이전 원장은 scripts/spaces/e2e-migrations.json에 연결하고 저장은 HTTP/PG, 앱 연결은 핵심/확장 E2E로 분담한다. 실패 스크린샷은 `.next/browser-components`에 남는다.

`pnpm e2e:spaces:production`은 새 소스·빌드 산출물·PostgreSQL·임시 HTTPS 서버에서 서명 세션, 프롬프트 저장/폐기와 설정의 재진입을 확인한다. 외부 업로드·생성을 실행하지 않고 운영 mock 차단을 유지한다. `--development`로 같은 흐름의 dev 준비 비용을 비교한다. 원본 `.env`와 서버는 사용하지 않으며 단계별 결과는 `.next/core-smoke`에 남긴다. `verify:release`에는 production 경로가 필수다.

검사 성능: 서버/API·순수 로직은 Node, DOM UI는 jsdom으로 분리하며 서버 fixture는 필요한 파일에만 적용한다. VERIFICATION_TEST_WORKERS=1~4로 unit 병렬도를 명시할 수 있다. 정상 기본4개, 메모리 경고 또는4core/8GiB 이하에서는2개와 별도 unit 배치를 사용한다. 결과의 workerPlan·executionBatches·unitTests에서 실제 설정과 파일/사례 시간을 확인한다.

격리 검사는 같은 checkout/toolchain/lock/config/NEXT_PUBLIC_* hash의 전용 source 경로에서 production build compiler cache만 보존한다. dev filesystem cache는 새 runtime과 함께 복원할 때 stale chunk 재시작이 발생하므로 격리 dev에서 끄고 복원하지 않는다. 소스와 runtime/static 결과는 정리하고 다음 실행에 새로 복사한다. compilerCache는 실제 profile/policy와 이전 데이터 존재 여부를 표시하며 실제 내부 hit나 속도 향상을 보장하지 않는다. SPACES_E2E_COLD=1은 캐시 없이 별도 임시 공간을 사용한다. 잠긴 cache workspace를 자동 삭제하지 않는다.

의존 설치는 검사별로 반복하지 않고 기존 node_modules를 공유한다. 보안 CI는 setup-node의 pnpm cache와 frozen lockfile install을 이미 사용한다. Coolify 원격 빌드 캐시의 실제 활성 여부는 로컬 설정만으로 확인하지 않는다.

`pnpm test:storage-contract:isolated`는 새 PostgreSQL·소스·실제 Leemage 프로젝트에서 PNG/WAV/MP4 업로드·원본 digest·소유자 접근 제한·큐 삭제를 확인한다. 저장소 연결부/SDK 변경과 `verify:release`에서 필수다. 일반 UI/로컬 전체 변경에 저장소 영향이 없으면 선택되지 않는다. manifest는 scripts만 바뀐 경우 외부 의존과 무관하다고 확인하며, lock/workspace 변경이나 불확실한 영향은 실제 계약을 요구한다. `LEEMAGE_API_KEY`와 `LEEMAGE_PROJECT_ID`가 필요하며, 필요한 검사의 인증 누락·외부 오류·준비/정리 실패는 nonzero로 종료한다. 계획의 external.required와 reasons에서 필요 여부와 근거를 확인한다. 로컬 fixture나 선택 옵션으로 이 검사를 대체하지 않는다. 실제 저장소를 쓰는 전체 화면 진단은 `SPACES_E2E_STORAGE_MODE=real pnpm e2e:spaces:isolated`로 실행할 수 있다. presign/confirm은3150ms, 다른 API는650ms의 기존 admission을 유지한다.

안전한 harness 확인은 다음 명령으로 실행한다.

```sh
pnpm load:stub-smoke
```

이 명령은 외부 네트워크·DB·provider 없이 loopback stub에서 10/50/100 RPS와 500건 burst를 실행한다. stub 결과는 애플리케이션 처리량으로 해석하지 않는다. 실제 앱 부하는 `scripts/load/production-readiness.k6.js`를 사용하며 `LOAD_CONFIRM=YES`가 필요하고 loopback이 아닌 대상은 `LOAD_ALLOW_NONLOCAL=YES`가 추가로 필요하다. 기본 읽기 비율은 History·Model·Monitoring 40%·40%·20%다.

```sh
LOAD_CONFIRM=YES \
LOAD_TARGET=http://127.0.0.1:3000 \
LOAD_AUTH_COOKIE='<local-admin-session-cookie>' \
k6 run scripts/load/production-readiness.k6.js
```

기본 profile은 각 10/50/100 RPS 구간 5초와 회복 구간 5초 뒤 500건 burst를 보내며, `LOAD_PROFILE=full`은 각 구간 2분·회복 30초로 실행한다. 기록할 값은 p95/p99, 예상 밖 5xx, 429, 503, 인증 오류, dropped iterations, RSS·event-loop delay, pool waiting, queue oldest age, worker 상태와 burst 이후 readiness 회복이다. 401/403은 fixture 또는 cookie 오류로 실패 처리하며 429/503은 별도 admission 결과로 집계한다. 10 RPS의 초기 기준은 p95 1초 미만·예상 밖 5xx 1% 미만·dropped 0이며 50/100 RPS는 수용 SLO가 아니라 측정 결과다. 현재 실제 앱 k6 결과와 provider 처리량은 확인하지 않았다.

2026-09-18 local loopback stub smoke는 모든 요청 실패 0건으로 완료됐다. 10 RPS는 21건·p95 5.08 ms·p99 9.61 ms, 50 RPS는 101건·p95 2.63 ms·p99 3.40 ms, 100 RPS는 201건·p95 2.23 ms·p99 2.90 ms였다. 500건 burst는 133.86 ms에 끝났고 p95 115.91 ms·p99 117.64 ms였다. 이 실행 환경에는 k6 binary와 인증된 격리 앱 fixture가 없어 실제 앱 시나리오는 실행하지 않았다. 이 수치는 harness 동작 증거일 뿐 앱 용량이나 SLO 통과 증거가 아니다.

## Catalog와 API key 사용 시각

AI Assistant용 OpenAI 호환 LLM은 관리자 모델 페이지에서 API 주소(`/v1`까지), 모델 ID, 시각 입력 지원 여부와 API 키를 등록한다. 주소는 공개 HTTPS 443 endpoint여야 하며 내부망·loopback·URL credential을 거부한다. 실제 호출에서도 DNS를 고정해 사설주소와 redirect를 차단한다. API 키 원문은 별도 `ModelCredential` 행에 AES-256-GCM으로 암호화하고 모델 JSON/Space Graph/목록 응답에 포함하지 않는다. 관리자 화면에서 빈 키로 저장하면 기존 키를 유지하고 새 키를 입력하면 교체한다. `MODEL_CREDENTIAL_ENCRYPTION_KEY`는 `openssl rand -base64 32`로 만든 32바이트 서버 비밀키를 모든 인스턴스에 동일하게 설정한다. 이 값을 잃거나 바꾸면 기존 LLM 키를 복호화할 수 없으므로 별도 비밀 저장소에 백업하고, 키 교체 전에는 credential 재암호화 절차를 준비한다. 미설정·잘못된 값에서는 LLM 키 등록/교체와 실행만 실패한다.

ModelCatalog cache는 프로세스별로 active/all 두 범위를 각각 60초 동안 보관한다. 같은 범위의 동시 cache miss는 하나의 in-flight DB 조회를 공유하고, 조회 실패는 cache에 기록하지 않아 다음 요청이 재시도한다. 관리자 변경 뒤 진행 중인 이전 조회가 새 cache를 복원하지 않으며, 변경 endpoint는 현재 프로세스 cache도 무효화한다.

다른 프로세스의 cache 무효화 전파를 운영 구성에 의존하지 않는다. Classic·Node·외부 generation admission은 제출 transaction 안에서 ModelCatalog의 현재 `isActive`와 media type을 다시 확인하므로 오래된 catalog로 신규 실행을 예약할 수 없다. 이미 예약된 작업은 worker claim 시 DB의 현재 `meta.concurrent_limit`를 읽어 오래된 runtime 설정으로 모델별 한도를 초과하지 않는다.

외부 API key 인증은 매 요청마다 DB의 key hash와 `status`를 확인한다. `lastUsedAt`은 감사 로그가 아니라 근사 사용 시각이며 5분보다 오래된 경우에만 `status=active` 조건부 UPDATE를 시도한다. 여러 프로세스가 동시에 touch해도 row 조건이 다시 평가되며, 이 부가 기록의 실패는 인증된 요청을 실패시키지 않는다. 폐기 검사는 이 경로와 분리된 정본 조회이므로 즉시 거부한다.

## 제공업체 모델 계약 재검토

HF 재가져오기는 원본 API/config와 관리자가 저장한 override를 비교한 초안으로 검토한다. 기존 카탈로그를 일괄 변경하거나 활성화하지 않는다. numeric/mixed choices, 복수·custom 선택, nullable·allowEmpty·default는 의미가 다르므로 기존 설정 JSON과 왕복 결과를 확인한다. metadata에 없는 모드별 요구사항은 providerConfig.input_rules로 명시한다. Gallery/File의 매체가 불분명하면 binding.media를 지정하고 per-field8·source/app 상한을 확인한다. 설명용 annotation 때문에 실패한 모델은 새 검증으로 다시 확인할 수 있지만 unknown keyword·State/session·지원 불가 구조는 계속 거부한다.

Modal은 registry의 관리형 workflow ID/version과 raw input_schema/advanced_schema를 확인하고 비활성 초안으로 저장 후 검토한다. prompt 없는 workflow에 필수 prompt를 합성하지 않는다. comfy-input-name의 pattern/enum은 사용자 URL이 아니라 upload가 반환한 filename의 제약이다. 업로드 뒤 raw schema 검증 실패는 GPU 제출을 중단한다. job ID·durable key·frozen origin/version/defaults를 변경해 재제출하지 않는다.

등록·저장·로컬 schema/payload 검증은 원격 생성 성공의 증거가 아니다. Space의 Gradio 버전·revision과 Modal 운영 proxy 버전을 확인한 뒤 필요한 경우 별도 승인된 GPU smoke로 검증한다. timeout과 cancel 실패는 원격 실행 취소를 보장하지 않는다. 결과 stream 미완료·불량 MIME/bytes·빈/부분 저장 실패를 성공으로 해석하지 않는다.

새 choice/input_rules metadata에는 DB migration이 필요 없지만 이전 binary가 같은 의미로 실행한다는 보장은 없다. rollback 전 신규 admission을 모델 비활성화로 막고 이미 예약된 작업은 snapshot 의미를 이해하는 binary에서 drain/reconcile한다. 이전 유효 설정을 백업에서 복원하고 실행 binary와 조건·파일·기본값 호환을 확인한 뒤 다시 활성화한다. unknown remote job을 임의 재생성하지 않는다. Node Banana 공급은 SOURCE의 commit/tree/checksum과 생성물 재현 검사를 함께 유지하며 local-candidate를 원격 게시된 provenance로 기록하지 않는다.

## SSE 연결과 느린 소비자

Graph generation event stream은 인증된 owner scope당 최대 5개, Node 프로세스당 최대 50개 subscriber를 허용한다. 이 값은 프로세스 로컬 예산이며, 여러 앱 인스턴스의 전체 연결 수를 보장하지 않는다. 전체 연결을 별도로 제한해야 하는 배포에서는 trusted ingress의 connection cap을 함께 설정한다. 프로세스는 PostgreSQL LISTEN 연결 하나를 공유하며 Graph별 subscriber에만 해당 event를 전달한다.

각 SSE `ReadableStream`은 32개 event chunk의 high-water mark를 사용한다. `desiredSize`가 0 이하가 되면 느린 reader로 판단해 stream을 닫고 heartbeat timer, abort listener와 broker subscription을 즉시 해제한다. broker cap 초과는 `stream.overloaded`와 `retryAfterMs=10000`으로 알리고, 브라우저는 이를 받은 뒤 최소 10초의 exponential backoff와 0.75~1.25 jitter로 재접속한다. 연결 중에는 15초 safety poll, 연결 실패·overload·EventSource 미지원 시에는 2초 owner-scoped DB polling이 상태의 정본을 회복한다. heartbeat는 15초 간격이며 client watchdog은 35초다.

## 종료와 재시작

SIGTERM/SIGINT에서 supervisor는 공통 runner의 새 선점을 중지하고 최대25초 drain 뒤 DB를 disconnect한다. 같은 signal handler를 중복 등록하지 않는다. 기한 초과 실행은 로컬 AbortSignal로 이전 소유자의 새 I/O와 결과 확정을 막으며, 미종료 attempt는 다음 서버의 만료 복구에서 발견한다. FFmpeg 자원 반환은 child close로 실제 종료를 확인한 뒤 수행한다.

lease 만료가 provider의 원격 실행까지 취소한다는 보장은 없다. 원격 결과를 다시 제출해 중복 과금할 수 있는 작업은 원격 id/jobId와 durable submission이 확인되지 않는 한 자동 재생성하지 않는다.

## Provider·storage·download I/O

provider 결과와 storage relay/download는 공통 bounded reader를 사용한다. 결과는 최대 8개, aggregate 512 MiB로 제한하고 매체별 파일 상한은 image 25 MiB, audio 100 MiB, video 500 MiB다. 512 MiB는 단일 요청이 process memory를 독점하지 못하게 하는 절대 안전 상한이며, output은 남은 aggregate budget을 다음 fetch/decode 전에 계산해 순차 처리한다. input도 최대 8개·aggregate 512 MiB로 순차 처리한다. HTTP 응답은 header 이후 body가 계속 도착하지 않아도 전체 deadline에서 종료되며, 선언된 `Content-Length`와 실제 stream 바이트를 모두 확인한다. provider/storage가 돌려준 download URL은 redirect hop마다 public address인지 확인하고 검증한 DNS address를 실제 socket에 고정한다.

generation body는 30초 안에 읽히지 않거나 client가 연결을 끊으면 중단한다. process당 heavy ingress permit은 2개이며 body parse부터 input upload와 submission 완료까지 유지한다. slot이 없으면 대기열을 늘리지 않고 503 `INGRESS_BUSY`를 반환한다.

generation owner/API key burst는 3건, upload burst는 2건, monitoring stats burst는 5건, 일반 read burst는 30건이다. PostgreSQL token bucket의 거부 상태는 한 token의 남은 deficit만 저장하므로 거부 요청을 반복해도 recovery 시간이 계속 늘어나지 않는다. 모든 429에는 계산된 `Retry-After`가 포함된다.

Classic·외부 API·provider-backed Node 실행은 payload와 결합된 idempotency key를 submission ledger에서 원자적으로 처리한다. failed 제출의 재시도는 advisory transaction 안에서 한 요청만 `preparing`으로 reclaim하고 나머지는 원래 request ID를 재사용한다. 브라우저 client는 같은 payload의 transport/5xx 재시도에서만 key를 유지하고 payload가 바뀌면 새 key를 만든다.

Leemage 파일은 presign → bounded PUT → confirm 순서로 처리한다. upload PUT은 120초 deadline과 선언 크기 검사를 사용하고, Modal upload/job 요청처럼 durable idempotency key가 있는 요청만 최대 3회(1/2/4초 exponential backoff와 작은 jitter) 재시도한다. 429/5xx는 retryable로 분류하지만, 결과 GET과 SDK가 취소를 지원하지 않는 호출의 caller timeout을 재시도나 취소 보장으로 해석하지 않는다.

운영 중에는 `IO_RESPONSE_TOO_LARGE`, `IO_STREAM_ABORTED`, provider 429/5xx, upload timeout을 구분해 기록해야 한다. 원격 provider가 취소를 지원하지 않아 lease 만료 뒤 side effect가 남을 수 있으므로, 해당 request/job ID를 reconcile·cleanup 확인 항목으로 남긴다.

## 공통 큐와 복구 규칙

QueueJob 등록은 업무 접수와 같은 transaction이다. paused 또는 DB 불가의 생성/편집/assistant 접수는503/Retry-After30으로 거절한다. cleanup intent의 업로드 보호·결과 연결·고아 정리 기록은 paused에서도 허용하여 기존 실행의 drain을 보장하고, 해당 작업의 실제 선점은 shared에서만 수행한다. 공통 runner는2초 fallback polling과 commit 알림, 종류별 순환 분배를 사용한다. 클러스터 자원 한도는 생성4+현재 모델별 cap, 서버 편집2, assistant4, 정리2이며 임의의 합산 한도는 없다. 포화 자원·실패한 순서 묶음은 다른 독립 작업의 선점을 막지 않는다.

- 실행권은 공통 QueueAttempt의 token/version/epoch·60초 lease·10초 heartbeat다. 기존 업무 lease 열은 projection이며 독립 실행 권한이 아니다.
- 실행권 상실 후 이전 소유자의 완료/결과 저장은 거절한다. 업무 결과·자산·노드 선택·큐 완료는 같은 transaction에서 확정한다.
- 생성·편집·assistant는 기본1회이며 유료/불명확 원격 호출을 자동 재생성하지 않는다. 원격 미시작이 확실하거나 이미지의 동일 Modal job ID에서 종료가 확인되면 예약을 반환한다. 취소 요청을 수락한 응답 뒤에도 동일 job ID의 종료 확인이 필요하다. 실행 후 미확정 상태는 reconciliation DLQ와 uncertain 자원 예약을 유지한다.
- 명시적 순서 묶음은 선행 성공 뒤에만 후속을 실행한다. 실패·취소·포기·상세 TTL 만료로 자동 진행하지 않는다. 묶음을 끝내려면 운영자가 group cancel을 사용한다.
- 알려진 Modal job은 관리자 reconcile로 GET 조회하고 완료된 결과만 collect 전용 새 실행으로 회수한다. 새 GPU POST나 원래 실패 row/ledger 덮어쓰기는 하지 않는다. 지원하지 않는 provider·실행 중·근거 부족은 미확정 상태로 보존한다.

## 외부 생성 배치

공개 API `3.2.0`의 배치는 이미지·영상·오디오 중 한 매체의 모델 하나를 사용한다. 접수 JSON은 `type`, `model`, 선택적 `projectIds`, 그리고 항목별 `comboKey`와 `dynamicParams`를 받는다. 파일 입력은 모델 스키마에 따라 URL 또는 data URL로 보낸다. 기존 이미지 클라이언트는 공유 시드·해상도와 항목별 프롬프트 형식을 계속 사용할 수 있다.

`EXTERNAL_IMAGE_BATCH_MAX_ITEMS`는 새 배치당 최대 항목 수이며 기본값은 500이다. 양의 정수를 지정한다. JSON 본문 상한은 1 MiB다. 미배차 항목이 있는 배치는 소유자당 4개, 전체 64개를 허용하며 이 한도에 도달하면 429 `IMAGE_BATCH_BACKLOG_FULL`을 반환한다. 실행 큐가 포화되면 수락한 배치는 DB에서 대기한다. 공유 큐가 활성화돼 있고 기존 소유자·모델·전역 한도에 여유가 있을 때 배차한다.

Modal 이미지 모델의 외부 배치는 모델에 저장된 `batch.path`·`batch.max_items`로 배차한다. Modal 측에도 같은 기본 환경변수와 상한이 있으며, 신규 접수에는 두 한도 중 작은 값을 사용한다. 기존 모델에 배치를 활성화하려면 Modal 관리자 가져오기에서 현재 워크플로 계약을 읽고 기존 모델을 갱신한다. 워크플로 결과가 PNG에서 WebP 등으로 바뀔 때는 호환 수집기와 스키마를 먼저 배포한 후 기존 모델의 워크플로 버전과 결과 MIME을 갱신한다. 저장된 원격 ID의 결과는 원래 이미지 형식으로 수집하며, 응답 유실 뒤 제출을 재생할 때는 기존 본문과 멱등 키를 사용한다.

Modal이 `batch.advanced_schema`를 제공하면 신규 배치 접수와 Modal 전송에서 이 계약을 사용한다. Z-Image Turbo WebP 배치 항목의 `dynamicParams.advanced__quality`는 정수 0~100을 받으며 Modal의 `advanced.quality`로 전달된다. 생략하거나 100을 지정하면 무손실이다. 호환 코드 배포 뒤 기존 운영 모델의 최신 계약을 다시 가져온 후 `batch.advanced_schema.properties.quality` 저장을 확인한다. 워크플로 버전 값이 같아도 배치 스키마는 추가될 수 있다. 기접수 배치의 생성 재시도는 최초 입력과 계약을 사용하며 결과 저장만 실패한 항목은 기존 결과를 수집한다.

응답이 유실되면 최초 접수 또는 재시도에 보낸 API 키와 `Idempotency-Key`, 본문을 그대로 사용해 응답을 다시 받는다. `GET /api/external/generations/batches/{batchId}`에서 comboKey별 상태, requestId, 매체별 결과 URL(`images`, `videos`, `audios`) 또는 안전한 실패 코드를 확인한다. 운영자는 requestId로 공통 큐와 DLQ를 찾을 수 있다. `reconciliation_required`는 관리자 reconcile로 원격 종료를 먼저 확인한다. 외부 배치 항목의 확정 실패는 배치 retry 경로에서 새 시도로 등록하며 원격 완료가 확인된 이미지 저장 실패는 기존 Modal 결과를 회수한다.

Modal 배치 조정 작업은 대표 요청의 공통 큐 작업으로 모델·공용 슬롯을 한 자리에 예약한다. 워커가 재시작되면 기존 예약과 제출을 이어받고, 원격 종료 뒤에는 미수집 결과의 다운로드와 저장만 계속한다. 상태·결과 경로에서 429가 반환되면 해당 Modal 연결의 `Retry-After`를 DB에 기록한다. 배치 기록 만료나 연결 변경으로 확인이 필요한 경우 새 요청을 제출하기 전에 원격 배치와 자산의 증거를 확인한다.

앱과 worker를 교체하기 전에 배치 매체 및 파일 준비 상태를 추가하는 DB 마이그레이션을 적용한다. 기존 배치는 이미지로 읽힌다. 파일 준비 중인 항목은 대기 상태이며, worker가 중단되면 준비 임대가 만료된 뒤 다시 처리한다.

## Modal GPU 추정 비용

모니터링 **배치**에서 Leesfield 배치 ID로 조회하면 전체 결과 수, 실행 종료와 결과 확정 시각, GPU 추정 비용을 볼 수 있다. 금액은 재시도를 포함한 고유 원격 실행의 저장 추정값을 합산한다. 결과만 다시 회수하면 원래 실행의 비용을 한 번 집계한다. 비용이 일부 확인되면 소계와 확인·대기·미확인 실행 수를 보여 준다. 배치 항목을 펼치면 개별 시도의 기록을 확인할 수 있다.

생성 이력 또는 생성 결과의 에셋 상세에서 **메타데이터** 탭을 열어 선택한 실행의 추정 USD와 GPU 종류·개수·실행 시간을 확인한다. **계산 근거**에는 기록된 금액, 단가 버전, 원격 작업 또는 배치 항목 ID가 있다. 생성 결과를 다시 받거나 다른 시도를 열었을 때는 화면이 가리키는 요청 ID의 비용을 확인한다.

공유 worker의 JSON 로그에서 `event=modal.gpu_cost`를 조회한다. 단건은 `requestId`와 `modalJobId`, 네이티브 이미지 배치는 `batchId`와 `comboKey` 및 `modalBatchId`·`modalItemId`로 찾는다. 영문·숫자·밑줄·점·하이픈으로 된 96자 이하의 comboKey를 그대로 표시한다. 그 외 키는 원본 UTF-8 바이트의 SHA-256 값이 `comboKeyHash`에 기록된다.

`gpuCostUsd`는 `gpuCount × gpuExecutionSeconds × gpuRateUsdPerSecond`로 추정한다. `estimated`는 계산 가능, `no_gpu`는 원격 응답에서 GPU 개수가 명시적으로 0인 경우다. `usage_unknown`이나 `rate_unknown`의 금액은 null이다. 집계할 때 숫자 금액만 원격 실행의 `gpuCostKey`별로 한 번씩 합산한다. 컨테이너 재시작이 로그 발행과 겹치면 같은 키의 로그를 다시 받을 수 있다.

`gpuRateVersion`은 계산에 적용한 Modal 공개 GPU 요금표 스냅샷이다. `src/server/modal-comfyui/gpu-cost-estimate.ts`에서 지원 SKU·요금과 스냅샷 날짜를 함께 관리한다. 추정값은 컨테이너 초기화·유휴나 크레딧을 포함한 청구액과 다를 수 있다. `modal.gpu_cost.record_failed`와 `modal.gpu_cost.publish_failed`는 비용 기록 및 발행 장애를 나타낸다. [Modal 공개 요금표](https://modal.com/pricing)

## DLQ 운영

서비스 대기열의4개 자원 카드에서 자리별 분할 점유와 한도·실행·미확정·가용 수를 보고, 모델별 병렬 한도 버튼에서 모델 자리를 확인한다. 병렬 표는 같은 시도의 자원 예약을 한 행으로 묶고 작업명·모델/처리기·실제 서버 ID·시간·상태를 표시한다. 현재/이력 표의 접수는 이번 처리 주기, 시작/실행 경과는 현재 시도 기준이다. 시작 전은 이번 주기 접수부터 최초 실제 실행까지이며 자동 재시도 간격을 합친 총 대기 시간이 아니다. 최초 접수 기준 기간 필터·정렬은 그대로다. 근거가 없으면 —, 외부 종료가 미확정이면 종료 미확인으로 표시한다. 상세 왼쪽의 처리 흐름·결과 요약과 오른쪽 일반 탭의 전체 요청 정보는 동일 현재 요청을 사용한다. 자동 갱신 켜짐/꺼짐은 화면 조회만 제어하며 큐 pause/activate나 실행 정책을 변경하지 않는다.

관리자 모니터링의 기본 **현재 작업**에서6종류의 현재 목록을 조회하고 **서비스 대기열**에서 전역 요약·4계열 실행 자리·모델별 한도를 확인한다. 에셋과 같은 좌측 메뉴에서 현재 작업·이력 조회·서비스 대기열·재처리 대기열·요청 통계 순서로 선택한다. 모바일은 모니터링 메뉴 버튼으로 펼친다. ‘실행 중’은 active 논리 작업 수이고 ‘결과 미확정’은 불확실한 예약을 남긴 작업 수다. 한 작업이 pool과 model을 함께 점유할 수 있으므로 자원별 예약 수를 합쳐 작업 수로 해석하지 않는다. capacitySource가 policy_default인 pool은 첫 작업 등록 전 설정 한도이며 실제 DB 자원 한도와 구분한다. 자원/점유1000개를 넘으면 화면의 잘림 안내와 작업 필터를 사용한다.

**재처리 대기열**은 표/모바일 카드의 논리 작업당 한 행이며 open/redriven 이력이 여럿이어도 미해결 작업 수는 한 번만 센다. 처리 상태·종류·실패 분류·오류·기간과 공통 검색을 적용하고 상세에서 원래/현재 실행 ID·모든 누적 시도·실패·관리자 조치를 상세 내부에서 스크롤하여 이어 확인한다. 기본 목록20개/최대100개, 일반 작업 목록50개/최대100개, 상세 하위20개/최대100개다. 원본이 삭제됐으면 보존 기록과 확인 불가 상태를 표시한다. 내부 요청 통계와 공개 History·Monitoring은 AI 어시스턴트도 포함하며 type=assistant 또는 all로 조회한다. 유형/모델/상태/실제 접수 API 키·기간으로 좁히고 공개 기본 범위는 소유자이며 전체 조회에는 monitoring:read-all이 필요하다. 어시스턴트 결과는 inputText/outputText로 제공하고 목록 각4,000자·상세 각20,000자로 제한한다. 서비스/재처리 대기열은 관리자 세션 전용이며 공개 History DELETE는 미디어3종만 지원한다. UI 유형은 드롭다운이며 기간은 날짜+초 단위 시간을 적용/취소하는 공통 팝오버다. 서비스 실행 작업은 접지 않고 모두 표시한다. 조회시각은 상세 헤더의 X 맞은편, 복사 결과는 공통 Toast에 표시한다. 요청 통계는 최근 작업 표를 제거하고4개 차트를2x2로 표시한다. 생성 결과의 프롬프트·입력·결과 미디어·오류/경고는 이력 조회의 일반 탭 상세 정보에서 확인하며 현재 재처리 execution의 requestId로 연결한다.

현재 작업은 기본 날짜 제한 없이 조회하고 이력 조회는 기본24시간/최대31일이다. 별도 실행 시간축 화면은 제공하지 않는다. 에셋과 같은 전체 화면 공통 상세에서 실제 접수·시작·로컬 종료 및 모든 시도·실패·관리 조치를 확인한다. 저장 버튼이 없는 읽기 전용 상세이며 모바일에서도 흐름 정보를 일반 탭에서 확인한다. 목록의 상태 아래 큐 일시중지 보조 문구를 숨겨도 실제 runtime 중지는 유지한다. 기록이 없는 과거 전환 시각은 추정하지 않는다. 작업 status·시도 outcome·DLQ state는 서로 다른 기록이다.

현재 첫 목록과 요약은4초 갱신하며 별도 주기 안내·서비스 전역 상태/조회시각 행·실패 묶음 안내는 화면에 표시하지 않는다. 뒤 페이지·이력·숨김/비활성 화면에서는 목록 polling을 멈춘다. 작업 상세 선택 중 목록 자동 재정렬도 정지한다. 조회 시각이 오래됐거나 갱신 경고가 보이면 마지막 성공 결과이며0건/정상으로 판단하지 않는다. 상세/조치 가능성은 공통 상세 하단의 새로고침 또는 조치 후 재조회한다. 미해결 작업 요약은 이동 링크를 제공하지 않으며 좌측 메뉴로 재처리 대기열을 연다. 처리 흐름의 연결된 단계와 시각별 내역에서 기록된 접수·시작·로컬 종료를 확인한다. overview는 전역 DB, 하단 heartbeat는 응답한 프로세스 한 곳의 상태다. 다른 서버가 정상이라고 추정하지 않는다.

결과 확인·재처리·포기 버튼의 사유와 영향을 검토한다. 가능성 조회는 읽기 전용이며 통과해도 실제 요청 때 최종 재검증한다. credential 존재만 사전 확인하며 private snapshot1MiB·입력 참조256개를 넘으면 불가 사유를 표시한다. 결과 확인은 저장된 Modal 이미지/영상 근거로 외부 상태 GET만 수행하며 임의 URL 입력이나 새 생성 POST는 하지 않는다. 종료가 확인되면 미확정 예약을 정리하며 성공 결과 파일 회수는 별도 재처리 접수의 collect 전용 실행으로 진행한다. 실행 중/지원 불가/근거 부족이면 예약을 유지한다. 재처리 접수는 완료가 아니고, 포기는 성공·외부 종료·예약 해제·순서 진행을 뜻하지 않는다.200 failed/accepted와 succeeded의 문구를 구분한다.

전송 응답이 끊기면 ‘같은 요청으로 다시 확인’을 사용한다. 같은 탭의 sessionStorage에 requestId/version/사유/내부 reference를 보관해 화면을 다시 열어도 같은 본문으로 확인한다. 충돌409는 최신 상세를 읽고 조치를 다시 검토한다.401/403은 관리자 로그인·origin,429는 Retry-After,503은 일시적인 서버 불가를 확인한다. 단건 이외 일괄·순서 묶음 취소·전체 pause/한도 편집은 이 화면에서 제공하지 않는다.

내부 경로 /api/internal/job-queue/dead-letters의 목록과 개별 상세에서 종류·오류 코드·기간·처리 상태로 페이지 조회한다. 목록 기본20/최대100이며 상세는 안전한 시도·원격 참조·차단/재투입 이력만 반환한다. prompt·파일 본문·credential·전체 URL은 반환하지 않는다.

관리자 변경 경로는 개별 dead-letters/:id/redrive, reconcile, abandon, batch와 groups/:id/cancel이다. production에서는 session의 adminEmail이 설정 관리자와 일치해야 하며 mutation origin을 검증한다. 변경은 actor10/전체30회 분당 제한, 단건16KiB·일괄32KiB 본문, 일괄 최대20개를 적용한다. requestId(UUID), expectedVersion, reason(3~120자의 안전한 대문자 코드)을 보내며 동일 requestId/본문은 같은 결과, 다른 본문 또는 오래된 version은409다. 성공·거절을 QueueAdminAction으로 감사한다.

redrive는 shared에서만 허용하며 현재 owner·snapshot·모델·자산·active-node/admission과 미확정 예약을 검증한다. 생성/편집/assistant는 원래 실패와 연결한 새 업무 ID, cleanup은 같은 object/revision의 새 cycle을 만든다. 원본 실패와 원래 순서는 유지한다. paused에서도 reconcile/abandon은 가능하지만 포기만으로 원격 종료나 자원 반환을 확정하지 않는다. 일괄 조작도 같은 단건 검사를 수행하고 항목별 결과를 반환한다.

JOB_QUEUE_DETAIL_RETENTION_DAYS는 기본30일, 허용1~365일이다. 공통 maintenance가 하루100개씩 resolved/abandoned 상세만 비운다. 미해결·순서 차단·미해제 예약은 정리하지 않으며 identity·누적 attempt·DLQ tombstone·request 감사는 유지한다. 삭제된 입력을 현재 값으로 대체하지 않고 재투입 불가 사유를 표시한다.

## Media storage cleanup

원격 object를 만드는 모든 현재 경로는 `MediaCleanupTask`에 provider/object identity를 unique key로 먼저 기록한다. Leemage 업로드는 presign 뒤 bounded PUT 전에 `uploading` intent를 저장하고, MediaAsset과 provenance를 commit하는 transaction에서 task를 `linked`로 연결한다. DB 저장 실패, 제출 실패, 만료 upload, lease 만료와 History 삭제 실패는 같은 identity의 `pending` task로 남아 cleanup worker가 재처리한다.

파일 정리도 공통 runner가 클러스터 전체 최대2개를 실행한다. 재시도는 cycle 총5회,60초부터 최대1시간 지연이며 마지막 실패는 terminal DLQ와 안전한 lastError에 남긴다.404는 성공이다. 실행 직전 asset usage/provenance를 다시 확인하여 참조 중이면 파일은 linked로 보존하고 삭제 작업은 cancelled, 시도 결과는 protected로 종료한다. 삭제 성공으로 표시하지 않는다. uploading grace 전과 linked는 ledger만 유지하고 QueueJob을 등록하지 않는다. intent 변경은 queueRevision을 증가시켜 오래된 완료를 차단한다. 파일·History 삭제는 deleting으로 즉시 숨긴 뒤 물리 삭제를 큐에서 수행하며 완료 후 failed tombstone과 누락 참조 ID를 유지한다.

정리 작업은 실패·유예 만료·명시적 삭제에서만 등록한다. linked는 정상 에셋의 수명 기록이고 uploading은 업로드 유예 기록이며 현재 작업에 새로 등록하지 않는다. 이전 버전의 linked/suspended 기록은 같은 저장소 identity·owner의 completed 에셋이 확인되고 시도0·활성/미확정/미해제 예약/미해결 실패/순서 묶음이 없을 때 maintenance가100개씩 취소한다. 파일과 ledger는 보존하며 연결 미확인 기록은 건드리지 않는다. 종료된 linked 기록의 표시는 정리 예약 해제다. 일반 탭에서 파일명(보존된 경우)·provider/object ID·정리 원인·현재 참조 수·재시도 시각을 대조한다. 사용처는 조회 시점의 사실이며 삭제 직전에 다시 확인한다.

운영자는 다음 상태를 DB에서 확인한다.

```sql
SELECT status, reason, COUNT(*)
FROM "MediaCleanupTask"
GROUP BY status, reason
ORDER BY status, reason;
```

failed cleanup은 lastError·누적 attempts·requestId와 DLQ/attempt를 함께 조사한다. 원인 해결 뒤 관리자 redrive로 새 cycle을 요청한다. requeueFailedStorageCleanups는 QUEUE_USE_DLQ_REDRIVE로 거절하며 attempts 초기화나 직접 processor 호출로 큐를 우회하지 않는다. linked/task/asset을 직접 삭제하지 않는다. 실제 Leemage retention/versioning은 별도 운영 설정이다.

## Health와 관측성

운영 probe는 다음 두 endpoint를 분리해 사용한다.

- `GET /api/health/live`는 process가 HTTP를 받을 수 있는지만 확인하며 DB, storage, provider와 worker를 호출하지 않는다. 응답은 200이다.
- `GET /api/health/ready`는 PostgreSQL `SELECT 1`을 최대 2초 기다리고 QueueRuntime이 shared/검증 완료이고 공통 runner가 schema 준비·시작 상태이며 중지 중이 아니고 heartbeat age10초 이하인지 확인한다. 모든 조건이 맞으면 200, 하나라도 실패하면 503이다. provider 장애는 readiness 자체를 영구히 실패시키는 조건으로 사용하지 않는다.
- `GET /api/health/metrics`는 로그인 session의 `adminEmail`이 있는 경우에만 사용할 수 있다. DB queue snapshot을 읽지 못하면 503을 반환한다. 이 endpoint는 여섯 kind의 준비·재시도·차단·실행·보호·최종 실패, 자원별 cap/예약/uncertain과 DLQ 상태·원인·재투입 결과, 공통 runner 상태와 heartbeat, process-local metrics, PostgreSQL pool 상태를 반환한다.

Coolify application health check는 HTTP `GET`, host `localhost`, internal port `3000`, path `/api/health/ready`를 사용한다. interval 10초, timeout 3초, retries 6회, start period 120초로 설정한다. 설정 저장만으로 실행 중 컨테이너가 바뀌지 않으므로 다음 deploy 또는 명시적 redeploy 후 실제 health 상태를 확인한다. 모든 컨테이너가 unhealthy면 proxy가 애플리케이션 응답 대신 `404` 또는 `No available server`를 반환할 수 있으므로, 설정 직후 deployment log와 내부 probe를 함께 확인한다.

모든 middleware 대상 요청은 `X-Request-ID`를 전달한다. 값이 96자 이내의 제한된 문자 형식이면 유지하고, 그 밖의 값은 서버 UUID로 교체한다. health, external, 세 매체 generation POST와 monitoring query endpoint는 이 ID를 구조화된 완료/오류 log와 HTTP status·duration metric에 함께 기록한다. SSE 연결은 장기 응답을 일반 HTTP duration으로 오인하지 않도록 기존 stream heartbeat·fallback 경로에서 관찰한다.

HTTP metric map은 최대 64개 route key, DB operation은 16개, provider는 8개, worker failure kind는 8개로 제한한다. process uptime·memory, HTTP status bucket·duration, DB/provider duration, pool의 `total/idle/active/waiting`을 기록한다. queue depth와 oldest pending은 PostgreSQL에서 조회하는 전역 상태이고, HTTP/provider/worker counter와 pool 상태는 인스턴스별 상태다. process-local counter는 재시작 시 초기화되며 여러 인스턴스의 합계로 해석하지 않는다.

log는 JSON 한 줄의 timestamp, event와 허용된 운영 필드만 출력한다. requestId·jobId·sourceId·executionId·attemptId·leaseVersion·runtimeEpoch·route·provider·worker·status·duration과 오류 타입을 사용하며 request body, prompt, owner email, API key, credential, full URL과 오류 원문은 기록하지 않는다. field 길이와 줄바꿈도 제한한다.

초기 운영 경보 기준은 `/api/health/ready` 503이 3회 연속, queue `oldestPendingAgeSeconds`가 300초 초과, 최종 실패/DLQ 미해결·reconciliation이1 이상 또는 가장 오래된 미해결/차단이300초 초과, pool `waiting`이 60초 이상 지속되는 경우다. 외부 collector·alert rule 자체는 이 저장소에 설치되어 있지 않으므로 배포 환경에서 이 응답과 로그를 수집하도록 연결한다.

간단한 probe는 다음처럼 실행한다.

```sh
curl -fsS https://<host>/api/health/live
curl -i https://<host>/api/health/ready
curl -i --cookie '<admin-session-cookie>' https://<host>/api/health/metrics
```

## 운영 확인 항목

- [ ] Coolify가 `main`, Nixpacks, Auto Deploy와 repository의 `nixpacks.toml` start command를 사용했는가
- [ ] deployment log에서 `release:migrate`와 `queue:bootstrap` 성공 뒤 Next.js server가 시작됐는가
- [ ] `/api/health/ready`가 내부 probe와 공개 endpoint에서 200이고 Coolify가 새 컨테이너를 healthy로 표시하는가
- [ ] 이전 버전 worker가 SIGTERM 이후 drain되고 35초 stop grace period 안에 종료됐는가
- [ ] SIGTERM에서 새 작업이 claim되지 않고 25초 drain 뒤 프로세스가 종료되는가
- [ ] 별도 시험 DB에서 process restart와 lease expiry 후 상태가 terminal로 수렴하는가
- [ ] Modal remote jobId가 있는 작업과 POST 직후 ID가 없는 작업의 recovery 결과를 확인했는가
- [ ] 실제 provider/storage의 원격 취소·backup·복원 정책을 코드 증거와 구분해 기록했는가

검사 전용 업로드 scheduler는 사용자별 capacity2 burst를 즉시 허용하고 이후10/min refill에만 대기한다. 실제 앱 rate limit과 업로드·확인 API는 그대로 통과한다.
