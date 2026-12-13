# Sen — Hệ thống hỗ trợ học tập cá nhân hóa bằng AI

Đồ án môn Hệ thống thông tin, Trường ĐH Công nghệ GTVT (UTT). Sinh viên tải tài liệu môn học, hệ thống dựng bản đồ kiến thức, chấm mức thành thạo 0–100 và soạn bài học riêng, mọi ý đều có trích dẫn về nguồn.

## Tải mã nguồn

```bash
git clone https://github.com/Wis-olle/Sen.git
cd Sen
```

## Chạy web có backend (`server/` + `ui-v2`)

Cần Node.js ≥ 24 (chạy thẳng `.ts`, không cần build). Backend Node (Hono + Prisma + SQLite) phục vụ luôn `ui-v2` và API `/api/*` ở cổng 3000. Cùng mã đó chạy trên mạng bằng Vercel + Turso (xem mục Deploy).

```bash
cd server
npm install
cp .env.example .env      # rồi dán khóa Gemini vào GEMINI_API_KEY (tạo ở aistudio.google.com)
npx prisma db push
npm run db:seed
npm run dev
```

Mở http://localhost:3000 → đăng nhập bằng chip demo (mật khẩu `demo1234`): `an@sv.utt.edu.vn` (chưa làm chẩn đoán, luồng sống), `binh@sv.utt.edu.vn` (đã làm, hồ sơ đối lập), `admin@utt.edu.vn` (mật khẩu quản trị cục bộ mặc định cũng là `demo1234`). Ba thuật toán thuần ở `server/src/domain/` (mastery, planner, grounding). Kiểm thử: `npm test` (DB tạm, không gọi AI). Seed dùng mốc ngày tương đối (ngày thi = hôm seed + 10/15 ngày), và An phải ở trạng thái "chưa làm chẩn đoán", nên ngay trước buổi demo chạy `npm run db:reset` khi server đang tắt.

**AI (Gemini, gọi thẳng qua REST, khóa ở `server/.env`):**

| Việc | Model mặc định | Thời gian ở free tier |
|---|---|---|
| Soạn bài học cá nhân hóa (trích dẫn, câu kiểm tra; qua cổng bám nguồn) | `gemini-3.6-flash` (`GEMINI_MODEL`) | ~30 giây |
| Dựng bản đồ khái niệm từ tài liệu tải lên | `gemini-3.6-flash` | 1–2 phút |
| Sinh đề chẩn đoán, đề luyện tập | `gemini-flash-lite-latest` (`GEMINI_FAST_MODEL`) | ~5 giây |
| Trợ giảng (trả lời có trích dẫn, dùng trí nhớ) | `gemini-flash-lite-latest` | 1–2 giây |

Model báo quá tải (503) thì tự đổi sang model kế tiếp trong chuỗi, cuối cùng là `gemini-3.1-flash-lite`. Quản trị đổi được model ở `admin-config.html` (lưu trong bảng `Setting`, không cần deploy lại). Mỗi lời gọi ghi một dòng `AiCall` (token, chi phí ước tính, lỗi), xem ở `admin-costs.html`; hạn mức 5 USD/ngày cho cả hệ thống và 60 lượt/ngày cho mỗi sinh viên (`server/src/domain/config.ts`). Chưa có khóa thì API trả lỗi sạch `AI_UPSTREAM_ERROR`, các bài seed vẫn học được. `GET /api/health` báo model đang dùng.

**Tài liệu tải lên** (`app-library.html`): PDF có chữ, Word (.docx), PowerPoint (.pptx), TXT, MD; tối đa 80 trang (hoặc 80 slide) mỗi lần. Chữ được đọc ngay trên trình duyệt (pdf.js cho PDF, JSZip cho Word/PowerPoint), chỉ phần chữ được gửi lên máy chủ, tệp gốc không rời máy. Mỗi trang/slide thành một đoạn mã `D1…Dn`, rồi AI dựng khái niệm và tiên quyết; môn đã có bản đồ thì chỉ gắn đoạn mới. Giáo trình Lập trình C bản mở: thư viện số UTT, handle 123456789/1630.

**Lưu ý khi phát triển:** `npm run dev` chạy `node --watch`: sửa file trong `server/src` làm máy chủ khởi động lại, việc AI đang chạy bị đánh dấu "gián đoạn" (UI có nút Thử lại). Khi demo dùng `npm start`.

## Deploy lên mạng (Vercel + Turso)

Bản đang chạy: https://sen-utt.vercel.app (dự án Vercel `sen-utt`). Máy chủ là một hàm Node 24 ở khu vực `iad1`, cùng nơi với cơ sở dữ liệu Turso (libSQL) để mỗi truy vấn chỉ mất vài mili giây; `ui-v2` được phục vụ như tệp tĩnh. Cục bộ vẫn dùng SQLite: `server/src/db.ts` tự chọn Turso khi có biến `TURSO_DATABASE_URL`.

**Cài một lần:**

1. Tạo dự án trên Vercel từ repo này. `vercel.json` ở gốc repo đã khai báo lệnh cài (`npm --prefix server ci --include=dev`) và lệnh dựng (`npm --prefix server run vercel-build`).
2. Vào Storage (Marketplace) của dự án, thêm **Turso** gói miễn phí. Vercel tự thêm `TURSO_DATABASE_URL` và `TURSO_AUTH_TOKEN` (có thể kèm tiền tố, `db.ts` vẫn nhận).
3. Thêm biến môi trường cho Production (chọn kiểu Secret):
   - `GEMINI_API_KEY`: khóa Gemini.
   - `ADMIN_EMAIL`, `ADMIN_PASSWORD` (từ 8 ký tự): tài khoản quản trị. Trên mạng không có tài khoản quản trị mặc định.
   - Tùy chọn `DEMO_ACCOUNTS=0` để tắt hai tài khoản demo An/Bình.

**Mỗi lần deploy** (từ thư mục gốc repo):

```bash
npx vercel@latest deploy --prod
```

Bước dựng (`server/scripts/vercel-build.mjs`) sẽ: tạo hoặc bổ sung bảng trên Turso (`scripts/db-apply.ts`, chỉ thêm, không xóa dữ liệu), seed tài khoản demo và quản trị nếu chưa có, đóng gói hàm API bằng esbuild và chép `ui-v2`. Nếu nối dự án Vercel với GitHub (Settings › Git) thì mỗi lần merge vào `main` sẽ tự deploy.

**Lưu ý:**

- Mỗi lần deploy, mật khẩu quản trị được đặt lại theo `ADMIN_PASSWORD`. Quên mật khẩu thì sửa biến đó rồi deploy lại, hoặc chạy `node --env-file=<tệp env tải bằng vercel env pull> scripts/set-admin-password.ts` trong `server/`.
- Môi trường Preview dùng chung cơ sở dữ liệu Turso với Production.
- Trước buổi demo, vào `admin-users.html` bấm "Đặt lại dữ liệu mẫu" để An quay về trạng thái chưa chẩn đoán.
- Mỗi phản hồi có tiêu đề `Server-Timing` (DevTools › Network) cho biết máy chủ xử lý mất bao lâu, để phân biệt chậm do máy chủ hay do mạng.

## Chạy web tĩnh không backend (`ui-v2`)

Chỉ cần trình duyệt (Chrome/Edge mới). Không có bước build. Dữ liệu là mẫu cứng trong HTML.

**Cách 1 — mở file trực tiếp:** mở `ui-v2/index.html` (nhấp đúp) là chạy được.

**Cách 2 — server tĩnh (khuyên dùng, đủ mọi hiệu ứng):** cần Node.js ≥ 18, chạy từ thư mục gốc repo:

```bash
npx --yes serve ui-v2 -l 5174
```

Rồi mở http://localhost:5174. Không có Node thì dùng Python: `python -m http.server 5174 --directory ui-v2`.

Trang vào: `/` landing → `/login.html` → `/app-dashboard.html` (xem luồng demo bên dưới). Tham số URL: `?static` tắt mọi animation để soi bố cục, `?lab` mở bảng thử chuyển động ở màn app, `?done` mở thẳng kết quả chẩn đoán (với `serve` có thể bỏ đuôi `.html`, ví dụ `/app-dashboard?static`).

Lớp chuyển động bổ sung (`ui-v2/motion.js`): 24 họ có khóa (nét vẽ tay tự vẽ, blob thở, doodle đung đưa, nút nhấn lún, số đếm lên, cạnh bản đồ chảy, tick đúng/rung sai, nổ doodle khi hoàn thành, chuyển trang mềm bằng View Transitions, viên than trượt trước khi đổi trang…). Thêm `?lab` vào URL bất kỳ màn app (ví dụ `/app-dashboard?lab`) để mở **bảng thử** bật/tắt từng họ; lựa chọn lưu trong trình duyệt (`localStorage` `sen.motion2`), nút "Mặc định" bật lại toàn bộ 24 họ (mặc định của web là bật hết). Lớp "minh hoạ sống" (`ui-v2/motion-assets.js`): các minh hoạ SVG được nội tuyến để nét tự vẽ khi hiện, nhân vật doodle lắp ráp theo lớp, thở/gật thưa, nảy khi rê chuột và phản hồi theo sự kiện (xong bài, nộp bài, tải lên xong). Nhóm G trong bảng thử. `?static` tắt toàn bộ; `prefers-reduced-motion` của hệ điều hành cũng tắt, trừ khi bấm "Vẫn bật chuyển động" trong bảng thử. Landing: tay mèo thò ra vỗ nút "Bắt đầu miễn phí" khi rê chuột (`ui-v2/paw.js`, tham khảo nút Get started của rive.app; đặt hướng bằng `data-paw="left|right|top"`).

## Luồng demo (có backend, dữ liệu thật)

| Bước | Trang | Thao tác demo |
|---|---|---|
| 0 | `login.html` | Bấm tài khoản demo An → Đăng nhập |
| 1 | `app-dashboard.html` | 3 môn của An, ngày thi, băng kế hoạch; sau chẩn đoán có bảng "Khái niệm còn yếu" và lịch tháng |
| 2 | `app-diagnostic.html?course=c-lang` | "Điền nhanh theo hồ sơ An" → Nộp bài → lưới thành thạo 8 khái niệm, kế hoạch v1 |
| 3 | `app-lesson.html` | "Học bài đầu tiên" → bài seed Câu lệnh điều kiện; khái niệm chưa có bài (vd Hàm) → AI soạn tại chỗ 1–3 phút; trả lời 3 câu → mastery và kế hoạch tính lại |
| 4 | `app-plan.html` | Lịch 2 tuần theo khung giờ rảnh, lý do của planner, lịch sử phiên bản; đổi ngày thi → Tính lại |
| 5 | `app-map.html` | Bản đồ tự xếp theo tiên quyết; bút chì đổi tên → "người sửa luôn thắng"; Xóa → tiên quyết được nối tắt |
| 6 | `app-library.html` | Tải PDF (chọn môn + khoảng trang) → 4 bước chạy thật → "Mở bản đồ"; môn mới → làm chẩn đoán do AI soạn |
| 7 | `app-tutor.html` | Hỏi bất kỳ → trả lời bám tài liệu, chip trích dẫn mở đoạn gốc, nhắc lỗi từng mắc |
| 8 | `admin-costs.html` (admin) | Chi phí, token, nhật ký AiCall thật, lỗi 24 giờ, Xuất CSV |

Bình (`binh@…`) đã làm chẩn đoán từ "hôm qua": cùng bài "Vòng lặp" nhưng dài 60 phút, không ôn tiên quyết, không có phần lỗi từng mắc — điểm khác biệt cá nhân hóa của đề tài.

Chưa làm (để ngỏ): nhập từ thư viện số và lấy thời khóa biểu từ cổng đào tạo UTT (cổng cần đăng nhập, không có API; hướng dự kiến là extension trình duyệt), đọc tệp Office đời cũ (.doc, .ppt).

Khung app ("khung B", chọn ngày 09/09): sidebar hổ phách hẹp 232 px (6 mục chính + nhóm "Khác" + thẻ gợi ý có minh họa đổi theo trang) · panel trắng bo 28 px có thanh tiêu đề cùng hàng ô tìm kiếm · rail phải 300 px (hồ sơ, lịch, mục lục, ngữ cảnh…); màn quản trị không có rail. Mỗi màn đúng 1 khối nhấn (than hoặc hổ phách) và ≥3 hình thức trình bày (thẻ tint, bảng trần, dải số, sơ đồ, minh họa). Minh họa dùng các họ asset miễn ghi công (Open Doodles, Iconoodle spot blob, doodle icons); `ui-v2/assets/` chỉ giữ những tệp các trang đang dùng.

## Cấu trúc

| Thư mục / file | Nội dung |
|---|---|
| `ui-v2/` | Landing, đăng nhập, 10 màn sinh viên (`app-*.html`) và 5 màn quản trị (`admin-*.html`); khung chung `app.css` + `shell.js` + `icons.js`); tài liệu thiết kế và biên bản review để ngoài repo |
| `server/` | Backend: `src/routes` (API), `src/services` (nghiệp vụ), `src/domain` (3 thuật toán thuần + cấu hình), `src/ai` (Gemini: bài học, bản đồ, đề chẩn đoán), `prisma/` (schema 22 bảng + seed), `scripts/` (dựng cho Vercel, tạo bảng Turso, đặt lại mật khẩu quản trị) |
