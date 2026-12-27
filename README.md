# 토로와 토큰이의 모임방

로그인 없이 링크만으로 함께 메뉴를 고르고 노래를 신청하는 모임용 페이지입니다.

- `public/index.html` : 화면
- `netlify/functions/api.mjs` : 투표 저장/조회 (Netlify Blobs 사용, 별도 데이터베이스 가입 없음)

## 배포
Netlify에서 **Add new project → Import an existing project → GitHub**로 이 저장소를 고르고, 설정은 그대로 둔 채 배포합니다.
파일을 끌어다 놓는 방식이 아니라 GitHub 연결로 배포해야 저장 기능이 동작합니다.
