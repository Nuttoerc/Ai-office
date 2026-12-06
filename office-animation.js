/**
 * office-animation.js
 * ระบบควบคุมแอนิเมชัน, State Machine และการเดินพักผ่อน (Idle Roaming) สำหรับตัวละคร 3D AI Office
 */
(function (global) {
  'use strict';

  // ตั้งค่าช่วงเวลาสุ่มเดินเล่น (หน่วย: วินาที) -> 300-600 วินาที = 5-10 นาที
  // (หากอยากทดสอบดูผลทันที สามารถลองแก้ชั่วคราวเป็น 10 และ 25 วินาทีได้ครับ)
  const ROAM_MIN_SEC = 300;
  const ROAM_MAX_SEC = 600;
  const ROAM_STAY_MIN_SEC = 10;
  const ROAM_STAY_MAX_SEC = 18;

  // พิกัดเป้าหมายรอบโต๊ะประชุม (World Coordinates)
  const MEETING_SEATS = {
    secretary:   { x:  0.0, z: -3.25, rotY: Math.PI },
    procurement: { x: -1.4, z: -3.25, rotY: Math.PI },
    admin:       { x:  1.4, z: -3.25, rotY: Math.PI },
    it:          { x: -2.6, z: -4.30, rotY: Math.PI / 2 },
    fund:        { x:  2.6, z: -4.30, rotY: -Math.PI / 2 }
  };

  // จุดพักผ่อน/ทำกิจกรรมรอบออฟฟิศสำหรับพนักงานที่ว่างงาน
  const ROAM_SPOTS = [
    { id: 'water_cooler', x:  7.4, z: -3.9, rotY:  Math.PI / 2 }, // แวะกดน้ำ
    { id: 'right_cab',    x:  7.4, z: -5.2, rotY:  Math.PI / 2 }, // หยิบเอกสารตู้ขวาบน
    { id: 'sofa_lounge',  x:  6.4, z: -2.3, rotY: -Math.PI / 2 }, // แวะมุมโซฟา
    { id: 'whiteboard',   x: -7.7, z:  2.0, rotY: -Math.PI / 2 }, // ยืนดูแผนงานบนไวท์บอร์ด
    { id: 'copier',       x: -7.3, z:  4.6, rotY: -Math.PI / 2 }, // ถ่ายเอกสาร
    { id: 'left_shelf',   x: -7.6, z: -2.6, rotY: -Math.PI / 2 }  // ดูแฟ้มชั้นหนังสือฝั่งซ้าย
  ];

  function randRange(min, max) {
    return min + Math.random() * (max - min);
  }

  class OfficeAnimator {
    constructor(THREE, roles, desks) {
      this.THREE = THREE;
      this.roles = roles;
      this.desks = desks;
      this.agents = {};
      this.isMeetingActive = false;
      this.occupiedSpots = new Set();

      this._initAgents();
    }

    _initAgents() {
      const nowSec = performance.now() / 1000;

      this.roles.forEach((r, index) => {
        const deskData = this.desks[r.id];
        if (!deskData || !deskData.avatar) return;

        const avatar = deskData.avatar;
        const deskRotY = r.rotY || 0;

        // คำนวณพิกัดเริ่มต้นในโลก 3D (World Space) โดยคิดเผื่อมุมหมุน rotY ของโต๊ะด้วย
        const homeWorldPos = new this.THREE.Vector3(
          r.pos[0] - 0.92 * Math.sin(deskRotY),
          0,
          r.pos[2] - 0.92 * Math.cos(deskRotY)
        );

        const seat = MEETING_SEATS[r.id] || { x: 0, z: -3.2, rotY: Math.PI };
        const meetingWorldPos = new this.THREE.Vector3(seat.x, 0, seat.z);

        const head = avatar.children[2] || null;
        const hair = avatar.children[3] || null;
        const armL = avatar.children[6] || null;
        const armR = avatar.children[8] || null;

        this.agents[r.id] = {
          id: r.id,
          role: r,
          desk: deskData,
          avatar: avatar,
          head: head,
          hair: hair,
          armL: armL,
          armR: armR,
          homePos: homeWorldPos,
          homeRotY: deskRotY,
          meetingPos: meetingWorldPos,
          meetingRotY: seat.rotY,
          currentWorldPos: homeWorldPos.clone(),
          currentRotY: deskRotY,
          phaseOffset: index * 1.35,
          state: 'idle', // 'idle' | 'working' | 'walking_to_meeting' | 'in_meeting' | 'walking_home' | 'walking_to_roam' | 'roaming'
          isWorking: false,
          roamSpot: null,
          roamTargetPos: null,
          roamStayUntil: 0,
          nextRoamTime: nowSec + randRange(ROAM_MIN_SEC, ROAM_MAX_SEC)
        };
      });
    }

    _releaseRoamSpot(agent) {
      if (agent.roamSpot) {
        this.occupiedSpots.delete(agent.roamSpot.id);
        agent.roamSpot = null;
        agent.roamTargetPos = null;
      }
    }

    _startRoaming(agent, nowSec) {
      const freeSpots = ROAM_SPOTS.filter(sp => !this.occupiedSpots.has(sp.id));
      if (!freeSpots.length) {
        agent.nextRoamTime = nowSec + 30;
        return;
      }
      const spot = freeSpots[Math.floor(Math.random() * freeSpots.length)];
      this.occupiedSpots.add(spot.id);
      agent.roamSpot = spot;
      agent.roamTargetPos = new this.THREE.Vector3(spot.x, 0, spot.z);
      agent.state = 'walking_to_roam';
    }

    setWorking(roleId, isWorking) {
      const agent = this.agents[roleId];
      if (!agent) return;
      agent.isWorking = isWorking;

      if (!this.isMeetingActive) {
        if (isWorking) {
          // หากกำลังเดินเล่นอยู่และมีงานเข้า ให้รีบเดินกลับโต๊ะทันที
          if (agent.state === 'walking_to_roam' || agent.state === 'roaming') {
            this._releaseRoamSpot(agent);
            agent.state = 'walking_home';
          } else if (agent.state !== 'walking_home') {
            agent.state = 'working';
          }
        } else if (agent.state === 'working') {
          agent.state = 'idle';
          agent.nextRoamTime = (performance.now() / 1000) + randRange(ROAM_MIN_SEC, ROAM_MAX_SEC);
        }
      }
    }

    toggleMeeting(active) {
      this.isMeetingActive = active;
      const nowSec = performance.now() / 1000;
      Object.values(this.agents).forEach(agent => {
        this._releaseRoamSpot(agent);
        if (active) {
          agent.state = 'walking_to_meeting';
        } else {
          agent.state = 'walking_home';
          agent.nextRoamTime = nowSec + randRange(ROAM_MIN_SEC, ROAM_MAX_SEC);
        }
      });
    }

    // แปลงพิกัด World Space กลับเป็น Local Space ของโต๊ะ (รองรับโต๊ะที่หมุน rotY)
    _applyWorldTransform(agent, worldPos, rotY) {
      const deskPos = agent.role.pos;
      const deskRotY = agent.role.rotY || 0;
      const dx = worldPos.x - deskPos[0];
      const dz = worldPos.z - deskPos[2];
      const cos = Math.cos(deskRotY);
      const sin = Math.sin(deskRotY);

      agent.avatar.position.set(
        dx * cos - dz * sin,
        worldPos.y,
        dx * sin + dz * cos
      );
      agent.avatar.rotation.y = rotY - deskRotY;
    }

    _moveTowards(agent, targetPos, targetRotY, dt, nextState) {
      const speed = 2.6;
      const dist = agent.currentWorldPos.distanceTo(targetPos);

      if (dist <= 0.05) {
        agent.currentWorldPos.copy(targetPos);
        agent.currentRotY = targetRotY;
        agent.state = nextState;
        return true; // ถึงเป้าหมายแล้ว
      }

      const dir = new this.THREE.Vector3().subVectors(targetPos, agent.currentWorldPos).normalize();
      const moveStep = Math.min(dist, speed * dt);
      agent.currentWorldPos.addScaledVector(dir, moveStep);

      agent.currentRotY = Math.atan2(dir.x, dir.z);
      return false;
    }

    update(t, dt, selectedRoleId) {
      const s = t / 1000;

      Object.values(this.agents).forEach(agent => {
        const d = agent.desk;
        const p = s + agent.phaseOffset;

        // 1. จัดการการเคลื่อนที่และ State Machine
        if (agent.state === 'walking_to_meeting') {
          this._moveTowards(agent, agent.meetingPos, agent.meetingRotY, dt, 'in_meeting');
        } else if (agent.state === 'walking_home') {
          const next = agent.isWorking ? 'working' : 'idle';
          const arrived = this._moveTowards(agent, agent.homePos, agent.homeRotY, dt, next);
          if (arrived && next === 'idle') {
            agent.nextRoamTime = s + randRange(ROAM_MIN_SEC, ROAM_MAX_SEC);
          }
        } else if (agent.state === 'walking_to_roam' && agent.roamTargetPos) {
          const arrived = this._moveTowards(agent, agent.roamTargetPos, agent.roamSpot.rotY, dt, 'roaming');
          if (arrived) {
            agent.roamStayUntil = s + randRange(ROAM_STAY_MIN_SEC, ROAM_STAY_MAX_SEC);
          }
        } else if (agent.state === 'roaming') {
          if (s >= agent.roamStayUntil) {
            this._releaseRoamSpot(agent);
            agent.state = 'walking_home';
          }
        } else if (agent.state === 'idle' && !this.isMeetingActive && !agent.isWorking) {
          if (s >= agent.nextRoamTime) {
            this._startRoaming(agent, s);
          }
        }

        // 2. จัดการท่าทางตามสถานะปัจจุบัน
        let bobY = 0;
        let headYaw = 0;
        let headPitch = 0;
        let bodyPitch = 0;
        let armSwingL = 0;
        let armSwingR = 0;

        const isWalking = (
          agent.state === 'walking_to_meeting' ||
          agent.state === 'walking_home' ||
          agent.state === 'walking_to_roam'
        );

        if (isWalking) {
          const step = Math.sin(s * 11 + agent.phaseOffset);
          bobY = Math.abs(step) * 0.065;
          bodyPitch = 0.06;
          armSwingL = step * 0.42;
          armSwingR = -step * 0.42;
        } else if (agent.state === 'working') {
          bobY = Math.abs(Math.sin(s * 7)) * 0.035;
          bodyPitch = 0.08;
          headYaw = Math.sin(s * 2.2 + agent.phaseOffset) * 0.16;
          headPitch = 0.08;
          armSwingL = Math.sin(s * 16) * 0.14;
          armSwingR = Math.cos(s * 16) * 0.14;
        } else if (agent.state === 'in_meeting') {
          bobY = Math.sin(p * 1.8) * 0.014;
          headYaw = Math.sin(p * 0.85) * 0.28;
          headPitch = Math.sin(p * 2.6) * 0.07;
          armSwingL = Math.sin(p * 1.4) * 0.06;
          armSwingR = -Math.sin(p * 1.4) * 0.06;
        } else if (agent.state === 'roaming') {
          // ท่ายืนพักผ่อน: หันมองซ้ายขวาและขยับตัวเบาๆ
          bobY = Math.sin(p * 2.0) * 0.018;
          headYaw = Math.sin(p * 1.1) * 0.35;
          headPitch = Math.sin(p * 1.8) * 0.05;
          armSwingL = Math.sin(p * 1.2) * 0.08;
          armSwingR = -Math.sin(p * 1.2) * 0.08;
        } else {
          bobY = Math.sin(p * 1.9) * 0.016;
          headYaw = Math.sin(p * 0.65) * 0.18;
        }

        // อัปเดตตำแหน่งและมุมหมุนของตัวละคร
        const renderPos = agent.currentWorldPos.clone();
        renderPos.y += bobY;
        this._applyWorldTransform(agent, renderPos, agent.currentRotY);
        agent.avatar.rotation.x = bodyPitch;

        if (agent.head) {
          agent.head.rotation.y = headYaw;
          agent.head.rotation.x = headPitch;
        }
        if (agent.hair) {
          agent.hair.rotation.y = headYaw;
          agent.hair.rotation.x = -0.35 + headPitch;
        }

        if (agent.armL) agent.armL.rotation.x = (Math.PI / 2.6) + armSwingL;
        if (agent.armR) agent.armR.rotation.x = (Math.PI / 2.6) + armSwingR;

        // 3. อัปเดตแสงหน้าจอคอมพิวเตอร์และไฟสถานะเหนือศีรษะ
        if (agent.isWorking) {
          d.screenMat.emissiveIntensity = 0.55 + Math.sin(s * 8) * 0.25;
          d.lampMat.emissive.setHex(0xf59e0b);
          d.lampMat.emissiveIntensity = 0.6 + Math.sin(s * 7) * 0.4;
        } else {
          const isSelected = agent.id === selectedRoleId;
          d.screenMat.emissiveIntensity = isSelected ? 0.4 : 0.15;
          d.lampMat.emissive.setHex(isSelected ? 0x10b981 : 0x000000);
          d.lampMat.emissiveIntensity = 0.8;
        }

        if (d.lamp) {
          d.lamp.visible = (agent.state === 'idle' || agent.state === 'working');
        }
      });

      return true;
    }

    // คืนค่าพิกัด X, Y, Z สำหรับให้ป้ายชื่อลอยตามตัวละครเวลาเดิน
    getLabelWorldPosition(roleId) {
      const agent = this.agents[roleId];
      if (!agent) return null;
      return {
        x: agent.currentWorldPos.x,
        y: 2.15,
        z: agent.currentWorldPos.z
      };
    }
  }

  global.OfficeAnimator = OfficeAnimator;
})(window);