# یافته‌های آزمون WebSocket close در محیط Worker برای D3

## وضعیت و دامنه

این سند نتیجهٔ آزمون‌های PR77 را ثبت می‌کند. آزمون‌ها در محیط محلی Cloudflare Workers-compatible test runtime با `WebSocketPair` اجرا شده‌اند؛ این نتیجه، آزمایش زنده روی شبکهٔ edge یا تضمین رفتار همهٔ شرایط قطع شبکه نیست.

- PR مبنا: PR77، Draft/open/unmerged
- آزمون‌ها: peer-initiated close و Worker-initiated close
- تغییر runtime production: ندارد
- تغییر accounting، migration، binding، route، secret یا deployment: ندارد

## یافتهٔ مستقیم

در آزمون peer-initiated:
- هر دو endpoint با `accept()` فعال شدند.
- client با code برابر 1000 و reason مشخص `close()` را فراخوانی کرد.
- endpoint سمت Worker رویداد close دریافت کرد.
- رویداد سمت Worker شامل code برابر 1000 و `wasClean === true` بود و socket به حالت CLOSED رسیده بود.

در آزمون Worker-initiated:
- هر دو endpoint با `accept()` فعال شدند.
- server سمت Worker `close(1000, ...)` را فراخوانی کرد.
- هر دو endpoint رویداد close دریافت کردند.
- رویدادهای هر دو سمت code برابر 1000، `wasClean === true` و readyState برابر CLOSED داشتند.

**نتیجه:** `CloseEvent.code`، `wasClean` و readyState به‌تنهایی مشخص نمی‌کنند کدام طرف close را آغاز کرده است. پس این مقادیر به‌تنهایی peer-close evidence نیستند.

## تطبیق با bridge فعلی

در `prepared-websocket-tcp-bridge.ts` مسیر `terminate` ابتدا state داخلی را به `stopped` تغییر می‌دهد و سپس، در صورت نیاز، `webSocket.close()` را فراخوانی می‌کند. handler رویداد close نیز وقتی state برابر `stopped` است، بدون ثبت `closeEvidence` بازمی‌گردد.

این ترتیب باید حفظ شود:
1. تغییر state به stopped قبل از آغاز close محلی؛
2. توقف budget و جلوگیری از پذیرش payload جدید؛
3. بستن/cancel کردن عملیات transport؛
4. نادیده‌گرفتن close event ناشی از shutdown محلی؛
5. عدم ساختن peer evidence از روی close code یا wasClean.

تست bridge موجود که local close را اجرا و انتظار `closeEvidence === null` دارد، این حفاظ را در سطح unit نیز پوشش می‌دهد. آزمون PR77 مکمل آن است و نشان می‌دهد چرا تشخیص منشأ close از روی CloseEvent به‌تنهایی کافی نیست.

## آنچه هنوز اثبات نشده است

این آزمون‌ها موارد زیر را ثابت نمی‌کنند:
- اینکه تمام داده‌های قبلی `send()` یا TCP write به مقصد نهایی تحویل شده‌اند؛
- اینکه پایان pumpها به معنی اتمام همهٔ I/Oهای runtime است؛
- اینکه WebSocket و TCP در همهٔ faultها و قطع‌های ناگهانی، terminal state قابل readback یکسانی دارند؛
- اینکه شمارنده‌های رزرو‌شده برابر بایت‌های تحویل‌شده‌اند؛
- اینکه رفتار محیط محلی در تمام شرایط شبکهٔ واقعی edge یکسان است.

بنابراین این PR مجوزی برای آزادکردن Coordinator یا settle کردن Grant بر اساس `wasClean` به‌تنهایی ایجاد نمی‌کند.

## تصمیم فنی برای ادامه

- مسیر فعلی peer clean-close فقط با منشأ رویداد قابل‌اعتماد در lifecycle داخلی bridge حفظ شود.
- هیچ‌گاه server-initiated close را با جعل peer evidence یا تبدیل reason به `websocket_clean_peer_close` ثبت نکنیم.
- quota settlement و connection-slot release دو transition مستقل باقی بمانند.
- برای server-initiated terminal باید یک evidence داخلی مجزا، دارای terminal operation ID، connection/grant identity، fencing token، epoch، snapshot نهایی و readback طراحی شود.
- پیش از پذیرفتن آن evidence باید تضمین شود هیچ payload جدیدی پذیرفته/forward نمی‌شود و همهٔ عملیات I/O مربوطه به پایان قطعی رسیده‌اند. اگر runtime نتواند این را اثبات کند، نتیجه uncertain می‌ماند.
- هیچ عددی برای Grant size، TTL، reporting cutoff یا retention از این آزمون استنتاج نمی‌شود.

## گام بعد

گام بعدی بررسی lifecycle کامل pumpها و عملیات write/send در bridge است تا مشخص شود آیا می‌توان پس از server-initiated termination یک snapshot نهایی و idempotent تولید کرد. اگر نتوان، مسیر fail-closed و reconciliation مستقل حفظ می‌شود. هیچ production route یا deployment تا تأیید صریح جداگانه فعال نخواهد شد.
