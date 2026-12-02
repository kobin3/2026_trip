P'tit Boule — Web build (P2P + QR rooms)
=======================================

เว็บ export ของเกม Pétanque 3D แนว portraits สร้างด้วย Godot 4.7.2
โปรเจกต์ต้นทาง:
C:\Users\tassa\Documents\vibecode\3d\Petanque


เปิดเล่น 2 ทาง
--------------
  1) PLAY SOLO — เล่นกับ AI
  2) HOST ROOM / JOIN ROOM — เล่น 2 คนผ่าน WebRTC (ไม่มี game server)

สำคัญ: อย่าดับเบิลคลิก index.html (file://) เพราะเบราว์เซอร์จะบล็อก .wasm / .pck
ให้เปิดผ่าน local server เท่านั้น

  1) ดับเบิลคลิก start-server.bat (ต้องมี Python 3 ใน PATH)
     หรือ cd เข้าโฟลเดอร์ games แล้วรัน
       python -m http.server 8099
     แล้วเปิด http://localhost:8099/petanque/

  2) บน GitHub Pages เปิด
     https://kobin3.github.io/2026_trip/games/petanque/

หมายเหตุ: WebRTC ต้องใช้ HTTPS หรือ http://localhost เท่านั้น


เล่น 2 คนด้วย QR Code (วิธีใหม่)
--------------------------------
Host (คนเปิดห้อง):
  1. กด HOST ROOM · SHOW QR
  2. จะมี QR Code + รหัสห้อง 8 ตัว เช่น FACTOR62 ขึ้นมา
  3. ให้เพื่อนสแกน QR ด้วยกล้องมือถือ

Guest (คนเข้าห้อง):
  1. สแกน QR ของ Host ด้วยกล้อง (หรือกล้องใน LINE)
  2. เบราว์เซอร์จะเปิดลิงก์ ...?room=รหัสห้อง ให้อัตโนมัติ
  3. เกมจะโหลด แล้วเข้าห้องให้เอง ไม่ต้องพิมพ์อะไร

เบื้องหลัง:
  * Host สร้าง WebRTC OFFER แล้วฝากไว้ที่ ntfy.sh ใน topic ของห้อง
  * Guest อ่าน OFFER จาก ntfy.sh แล้วส่ง ANSWER กลับ
  * จากนั้นข้อมูลเกมวิ่งตรงแบบ peer-to-peer (host เป็นคนคุมเทิร์น/คะแนน)
  * ntfy.sh ใช้แค่ส่งข้อความ handshake ไม่กี่ KB ไม่ใช่ game server
  * รหัสห้องสุ่มใหม่ทุกครั้ง และตัดตัวอักษรที่อ่านสับสน (0/O, 1/I/L, 5/S) ออก

ถ้าเน็ตบล็อก ntfy.sh:
  กด MANUAL CODES ในหน้า Host หรือ Join แล้วส่ง OFFER/ANSWER ด้วยการ copy-paste ผ่านแชทได้เหมือนเดิม


ปุ่มและวิธีการเล่น
------------------
* ลากเพื่อโยน = ดึงลงบนสนาม (แรงตามระยะที่ดึง) แล้วปล่อย
* เล็งแบบสลิงช็อต: ลากนิ้วไปซ้าย = ลูกเอียงไปขวา, ลากนิ้วไปขวา = ลูกเอียงไปซ้าย (สูงสุด ±25°)
* สลับท่า = ปุ่ม ROLL / LOB มุมขวาล่าง
* วางกับดัก = แตะไอคอนมุมซ้ายล่าง แล้วแตะสนาม
* 3 ลูกต่อฝั่ง, ฝั่งที่ลูกไม่ใกล้สุดเป็นคนโยนต่อ, ถึง 7 คะแนนก่อนชนะ


สนามและพลังปา
-------------
* เลือกสนามได้ 4 แบบในล็อบบี้:
  - COURTYARD   : สนามเรียบคลาสสิก
  - DUNES       : เนินทรายลูกคลื่น
  - TERRACES    : สนามเอียงและนูนกลาง
  - SUNKEN BOWL : แอ่งทรายกลางสนาม
* ใน P2P ให้ Host เลือกสนาม; Guest จะเล่นสนามเดียวกับ Host อัตโนมัติ
* พื้นไม่เรียบจริง: ลูกบอล/แจ็คกลิ้งตามเนิน และ trajectory 20 จุด/AI
  คำนวณจากความสูงจริงของสนาม
* พลังปาสูงสุด 2 เท่าของเดิม (แนวนอน) พร้อมวิถีโค้งที่แรงขึ้น
  - ดึงเบา-กลาง (ประมาณ 25-50%) สำหรับการเล็ง/กลิ้งปกติ
  - ดึงแรงสุดสำหรับ "ช็อต" Smash; มีกำแพงล่องหนสูง 25 ม. กันลูกออกนอกสนาม
* วงวัดระยะลอยเหนือเนิน (no-depth) เพื่อให้อ่านระยะได้ชัด


ไฟล์ในโฟลเดอร์นี้
------------------
index.html, index.js, index.wasm, index.pck, index.icon.png,
index.apple-touch-icon.png, index.audio.*.worklet.js
(อย่าลบไฟล์ใดออก เพราะเกมจะโหลดไม่ครบ)

เว็บ build ใช้ Compatibility renderer (WebGL2) และปิด threads
จึงไม่ต้องตั้งค่า COOP/COEP header


สร้าง build ใหม่
----------------
godot --headless --path C:\Users\tassa\Documents\vibecode\3d\Petanque ^
  --export-release "Web" C:\Users\tassa\Documents\personal\travel\games\petanque\index.html
