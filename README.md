# 남김

매입, 재고, 판매, 수익을 관리하는 한국어 개인 장부입니다. 처음에는 이 브라우저의 IndexedDB에만 기록합니다.

- [개인 장부 열기](https://aiultramin-prog.github.io/resale-ledger-v2/)
- [공용 PC 임시 모드](https://aiultramin-prog.github.io/resale-ledger-v2/?shared=1)
- [오프라인 파일](https://aiultramin-prog.github.io/resale-ledger-v2/namgim-offline.html) · 파일을 PC에 저장한 뒤 브라우저로 여세요. 거래 내역은 ZIP으로 따로 보관하세요.

## 개인 장부

홈에서 첫 매입을 기록하거나 기존 앱의 JSON, 남김 ZIP 백업을 가져오세요. 휴대폰에서는 개인 장부를 홈 화면에 추가한 뒤 그 아이콘으로 여는 것을 권합니다. 브라우저가 저장 공간을 정리할 수 있어 주기적으로 ZIP과 CSV를 별도 보관하세요.

## 선택 사항인 GitHub 동기화

1. GitHub에서 장부만 담을 비공개 저장소를 만들고 README로 초기화하세요. 기존 장부가 있는 저장소를 연결해도 됩니다.
2. 더보기에서 기기 동기화를 선택하고 비공개 저장소의 소유자와 이름을 확인하세요.
3. 해당 저장소 하나에만 Contents 읽기와 쓰기를 허용한 fine-grained 토큰을 발급하고 앱의 연결 화면에 입력하세요. 토큰을 URL과 메시지에 넣지 마세요.
4. 개인 기기의 자동 연결은 브라우저에 키와 암호화된 토큰을 저장합니다. 같은 출처의 코드와 기기 사용자를 신뢰할 때만 사용하세요. 개인 정보는 GitHub 비공개 저장소의 이력에 남습니다. 저장소를 공개로 바꾸면 안 됩니다.
5. 공용 PC에서는 시크릿 창에서 공용 PC 링크를 사용하세요. 거래·연결 정보는 탭 안에서만 사용합니다. 동기화 완료 후 모든 시크릿 창을 닫으세요. 신뢰하지 않는 컴퓨터에 토큰을 입력하지 마세요.

## 빌드 및 배포

Node.js 24 환경에서 `npm ci`, `npm test`, `npm run build`를 순서대로 실행합니다. 생성한 dist의 내용만 docs에 복사합니다. GitHub Pages에서 main 브랜치의 docs 폴더를 게시합니다. 사용자 데이터와 토큰을 앱 저장소에 커밋하지 마세요.

Pretendard Variable은 길형진의 서체로 SIL Open Font License 1.1을 따릅니다.
