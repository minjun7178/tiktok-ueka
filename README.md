# TikTok UEKA

Windows에서 Google Chrome의 공식 TikTok Shop Affiliate Center 화면으로 크리에이터 태그와 Target Collaboration을 운영합니다. Node.js 22.14 이상과 Chrome이 필요합니다.

## Windows·Google Chrome 초기 설정

새 PC에서 clone한 폴더를 Codex로 열고 **“TikTok UEKA 초기 환경 맞춰줘. Windows와 Google Chrome 기준으로 설치 확인하고 초기 설정까지 해줘.”**라고 입력하세요. Codex 없이 직접 설치할 때는 PowerShell에서 아래 명령을 실행하면 됩니다.

```powershell
git clone https://github.com/minjun7178/tiktok-ueka.git
cd tiktok-ueka
powershell -NoProfile -ExecutionPolicy Bypass -File .\setup.ps1
```

`setup.ps1`은 Node.js 22.14 이상과 PC에 설치된 **Google Chrome**을 확인합니다. Windows의 `winget`으로 필요한 프로그램을 설치하고, 잠긴 버전의 npm 의존성을 설치한 뒤 환경 검사와 `.local/config.json` 초기 생성을 완료합니다. 같은 명령을 다시 실행해도 기존 로컬 설정은 유지됩니다.

설치 창에서 Windows 승인을 요청하면 담당자가 확인합니다. `winget`을 사용할 수 없는 PC는 Node.js 22.14 이상과 Google Chrome을 직접 설치한 뒤 같은 명령을 다시 실행합니다.

초기 설정의 계정·상품 ID는 자리표시자입니다. 담당자가 `.local/config.json`에 실제 Shop 이름과 ID를 입력하고 `npm.cmd run login`을 실행합니다. 전용 Google Chrome이 [미국 Seller Center 로그인](https://seller-us.tiktok.com/account/login)을 엽니다. 같은 탭에서 로그인·인증을 완료하고 Shop 홈이 뜨면 터미널에서 Enter를 누릅니다.

## 새 캠페인

1. `.local/config.json`에 새 캠페인 ID, Shop 이름·ID, 복제 원본 초대 ID, 제목, 시작일·기간·만료일, 상품 ID·표시명·수수료와 초대 문구를 입력합니다. 날짜는 KST 기준이며 35일은 5주입니다.
2. `target_tags`는 `lv4up1-lv4up52` 같은 범위나 `L3-1-L3-3,ADD1111-1,L2NEW-1116` 같은 혼합 목록을 받습니다. 50명 미만인 태그는 `target_tag_counts`에 예상 인원을 적습니다. 초대만 보내려면 `share_to_im: false`, 메시지를 포함하려면 `true`와 `message_text`를 입력합니다. 상품은 한 개 또는 여러 개를 지정할 수 있습니다.
3. `npm run config`로 전체 조건을 검토하고, 발송 요청과 승인을 받은 뒤 `npm run plan`과 `npm run preflight`를 실행합니다. 사전 점검은 실제 계정·상품·기간·커미션·첫 대기 태그를 확인합니다. 준비 중인 폼에서 Send, Share, Save draft는 차단됩니다.
4. `npm run send`에서 터미널의 정확한 확인 문구를 입력합니다. `npm run status`로 배치별 실제 초대 수와 메시지 결과를 확인합니다. Send 전 실패만 재시도할 때는 먼저 상태를 확인하고 `npm run send -- --retry-failed`를 사용합니다.

무료 샘플은 상품별 설정을 상속합니다. `expected_sample_approval`을 `AUTO` 또는 `MANUAL`로 지정하면 사전 점검에서 담당자가 TikTok의 **상품별** 설정을 확인하고 확인 문구를 입력해야 합니다. `INHERIT`는 초대 폼에서 상품별 설정 사용만 검증합니다.

Send 후 확실한 새 초대 ID가 보이지 않으면 초대 목록을 확인합니다. 확인이 끝나지 않은 배치는 `UNCERTAIN` 상태로 기록합니다. 이미 클릭한 Share는 자동 재전송하지 않습니다. Share 대상 인원과 전달 확인 인원을 구분합니다.

## 크리에이터 준비

- 뷰티 분야 Lv.3 이상 후보만 확인하려면 `npm run creators:discover -- --shop-id <shop-id> --min-level 3 --limit 50`을 실행합니다. 결과의 계정과 현재 레벨을 검토해 같은 레벨끼리 다음 단계의 코호트로 지정합니다. `--category`에는 TikTok 화면의 카테고리 이름을 입력합니다.
- 완전 미태그인 Lv.3 이상을 계획하려면 `npm run tags:level:plan -- --min-level 3 --untagged-only --tag-prefix L3NEW- --shop-id <shop-id>`를 실행합니다. 계획을 검토하고 같은 옵션으로 `npm run tags:level:run -- --apply ...`를 실행한 뒤 표시된 확인 문구를 입력합니다.
- Find Creators에서 알려진 계정들을 검증하고 추가·태깅하려면 `.local/creator-cohort.json`에 `handles` 배열, `expected_level`, `tag_name`, 필요하면 `required_category`를 입력합니다. `npm run creators:plan -- --campaign-file .local/creator-cohort.json --shop-id <shop-id>`로 읽기 전용 검증을 하고, `npm run creators:tag -- --apply --shop-id <shop-id>`에서 승인 문구를 입력합니다. `npm run creators:audit -- --shop-id <shop-id>`로 적용 상태를 확인합니다.
- 이미 Manage Creators에 추가한 최신 그룹은 `tags:recent:plan`과 `tags:recent:run`으로 태깅할 수 있습니다. 계획의 인원·레벨·태그를 확인한 뒤 실행합니다.
- 기존 방식의 `tags:lv3:*`와 `tags:lv4:*` 명령도 유지합니다.

캠페인, 크리에이터 입력, 진행 기록, 로그인 프로필은 `.local/`에 저장합니다. 새 담당자는 전용 Chrome에서 직접 로그인합니다. `npm test`는 로컬 화면과 가짜 캠페인으로 동작을 검증합니다. 실제 TikTok 발송에는 위 사전 점검과 승인이 필요합니다.
