import React, { useEffect, useRef } from "react";
import Matter from "matter-js";

/** Format force direction as [D], [R 30° D], etc. Canvas: +x right, +y down. */
function formatForceDirection(x: number, y: number): string {
  const mag = Math.sqrt(x * x + y * y);
  if (mag < 0.01) return "-";
  const angleDeg = (Math.atan2(y, x) * 180) / Math.PI;
  const a = Math.round(Math.abs(angleDeg));
  if (a <= 5) return "[R]";
  if (a >= 175) return "[L]";
  if (angleDeg >= 85 && angleDeg <= 95) return "[D]";
  if (angleDeg >= -95 && angleDeg <= -85) return "[U]";
  if (angleDeg > 0 && angleDeg < 90) return `[R ${a}° D]`;
  if (angleDeg > 90 && angleDeg < 180) return `[L ${180 - a}° D]`;
  if (angleDeg < 0 && angleDeg > -90) return `[R ${a}° U]`;
  return `[L ${a}° U]`;
}

export type PhysicsObject = {
  id: string;
  body: Matter.Body;
  type: "box" | "ball" | "ramp" | "rope" | "spring";
  fixed?: boolean;
  length?: number;
  height?: number;
  /** Rope only: id of object the rope is attached to */
  connectedObjectId?: string | null;
  /** Spring only: angle in radians (0 = right, free end direction) */
  springAngle?: number;
  /** Spring only: rest length in px */
  restLength?: number;
  /** Spring only: stiffness (0–1, default 0.08) */
  springStiffness?: number;
};

type Props = {
  gravityY?: number;
  onObjectSelect?: (obj: PhysicsObject | null) => void;
  onAddObject?: (type: "box" | "ball" | "ramp" | "rope" | "spring", x: number, y: number) => void;
  /** Called when user clicks an object while a rope is waiting to connect */
  onRopeConnectToObject?: (ropeId: string, objectId: string) => void;
  selectedObjectId?: string | null;
  objects?: PhysicsObject[];
  objectData?: any;
  onForceDataUpdate?: (forces: any) => void;
  canvasHeight?: number;
  /** Called with (width, height, groundLevelY) - groundLevelY is y where Ep=0 (top of ground) */
  onCanvasDimensions?: (width: number, height: number, groundLevelY: number) => void;
  /** Called when user starts/stops dragging - use to pause energy tracking while dragging */
  onDragChange?: (isDragging: boolean) => void;
  /** Called when user releases object - (mechEnergy, releasePos, releaseVel) */
  onDragEnd?: (mechanicalEnergy: number, releasePos: { x: number; y: number }, releaseVel: { x: number; y: number }) => void;
  /** Spring data for inspector: springId -> { compression, elasticPE, currentLength, restLength } */
  onSpringDataUpdate?: (data: Record<string, { compression: number; elasticPE: number; currentLength: number; restLength: number }>) => void;
};

export default function PhysicsWorld({
  gravityY = 9.81,
  onObjectSelect,
  onAddObject,
  selectedObjectId,
  objects = [],
  objectData,
  onForceDataUpdate,
  canvasHeight,
  onCanvasDimensions,
  onDragChange,
  onDragEnd,
  onRopeConnectToObject,
  onSpringDataUpdate,
}: Props) {
  const sceneRef = useRef<HTMLDivElement | null>(null);

  // Keep refs so we can clean up safely (especially under React StrictMode)
  const engineRef = useRef<Matter.Engine | null>(null);
  const renderRef = useRef<Matter.Render | null>(null);
  const runnerRef = useRef<Matter.Runner | null>(null);
  const groundRef = useRef<Matter.Body | null>(null);
  const wallsRef = useRef<Matter.Body[]>([]);
  const bodiesRef = useRef<Map<string, Matter.Body>>(new Map());
  const selectedBodyRef = useRef<Matter.Body | null>(null);
  const objectsMapRef = useRef<Map<string, PhysicsObject>>(new Map());
  const isDraggingRef = useRef<boolean>(false);
  const mouseConstraintRef = useRef<Matter.MouseConstraint | null>(null);
  const collisionPairsRef = useRef<Set<string>>(new Set());
  const ropeConstraintsRef = useRef<Map<string, Matter.Constraint>>(new Map());
  const springEndpointsRef = useRef<Map<string, Matter.Body>>(new Map());
  const springConstraintsRef = useRef<Map<string, Matter.Constraint>>(new Map());
  const lastSpringAngleRef = useRef<Map<string, number>>(new Map());
  const forceDataRef = useRef<{
    Fn: { x: number; y: number; total: number; isCircular?: boolean };
    Ff: { x: number; y: number; total: number; isCircular?: boolean };
    Fair: { x: number; y: number; total: number };
    Fg: { x: number; y: number; total: number };
    Ft?: { x: number; y: number; total: number; direction?: string; isCircular?: boolean };
    Fs?: { x: number; y: number; total: number; direction?: string };
  } | null>(null);
  const SPRING_STIFFNESS = 0.08;
  const SPRING_DAMPING = 0.15;
  

  // Create object helper
  const createObjectBody = (
    type: "box" | "ball" | "ramp",
    x: number,
    y: number,
    id: string,
    fixed?: boolean
  ): Matter.Body => {
      if (type === "box") {
        return Matter.Bodies.rectangle(x, y, 60, 60, {
          restitution: 0.4,
          friction: 0.2,
          render: { fillStyle: "#58a6ff" },
          // Prevent tunneling
          slop: 0,
          density: 0.001,
        });
      } else if (type === "ball") {
        return Matter.Bodies.circle(x, y, 28, {
          restitution: 0.8,
          friction: 0.02,
          render: { fillStyle: "#f97316" },
          // Prevent tunneling
          slop: 0,
          density: 0.001,
        });
      } else {
        // Ramp - triangle shape (sloped surface)
        // Create a right triangle: width=120, height=40
        const vertices = [
          { x: -60, y: 20 },   // Bottom left
          { x: 60, y: 20 },    // Bottom right
          { x: 60, y: -20 },   // Top right (slope)
        ];
        const body = Matter.Bodies.fromVertices(x, y, [vertices], {
          restitution: 0.1, // Lower restitution for less bounciness
          friction: 0.5,
          render: { fillStyle: "#10b981" },
          slop: 0,
          density: 0.001,
          isStatic: fixed === true, // Static if fixed, dynamic otherwise
        });
        return body;
      }
  };

  useEffect(() => {
    const sceneEl = sceneRef.current;
    if (!sceneEl) return;

    // Clear anything left behind (helps in dev hot reload)
    sceneEl.innerHTML = "";

    const engine = Matter.Engine.create();
    engineRef.current = engine;

    // Enable continuous collision detection to prevent tunneling
    engine.timing.timeScale = 1;
    engine.enableSleeping = false;
    // Use smaller time steps for better collision detection
    engine.timing.timestamp = 0;

    engine.world.gravity.y = gravityY;

    const width = sceneEl.clientWidth || 900;
    const height = sceneEl.clientHeight || 600;

    const render = Matter.Render.create({
      element: sceneEl,
      engine,
      options: {
        width,
        height,
        wireframes: false,
        background: "#0b1020",
      },
    });
    renderRef.current = render;

    // Ground (friction 0.3 = typical concrete/wood)
    const GROUND_FRICTION = 0.3;
    const ground = Matter.Bodies.rectangle(width / 2, height - 30, width, 60, {
      isStatic: true,
      friction: GROUND_FRICTION,
      render: { fillStyle: "#1f2a44" },
    });
    groundRef.current = ground;

    // Walls (left, right, top) - positioned at edges, infinitely thick outside
    const wallThickness = 10000; // Very thick, extends outside visible area
    const WALL_FRICTION = 0.3;
    const leftWall = Matter.Bodies.rectangle(
      -wallThickness / 2, // Positioned outside left edge
      height / 2,
      wallThickness,
      height + wallThickness * 2, // Extends beyond top and bottom
      {
        isStatic: true,
        friction: WALL_FRICTION,
        render: { fillStyle: "#1f2a44", visible: false }, // Invisible but still collides
        chamfer: { radius: 0 },
      }
    );
    const rightWall = Matter.Bodies.rectangle(
      width + wallThickness / 2, // Positioned outside right edge
      height / 2,
      wallThickness,
      height + wallThickness * 2,
      {
        isStatic: true,
        friction: WALL_FRICTION,
        render: { fillStyle: "#1f2a44", visible: false },
        chamfer: { radius: 0 },
      }
    );
    const topWall = Matter.Bodies.rectangle(
      width / 2,
      -wallThickness / 2, // Positioned outside top edge
      width + wallThickness * 2,
      wallThickness,
      {
        isStatic: true,
        friction: WALL_FRICTION,
        render: { fillStyle: "#1f2a44", visible: false },
        chamfer: { radius: 0 },
      }
    );

    wallsRef.current = [leftWall, rightWall, topWall];
    Matter.World.add(engine.world, [ground, leftWall, rightWall, topWall]);

    // Ground top surface (where Ep=0) is at y = height - 60
    const groundLevelY = height - 60;
    onCanvasDimensions?.(width, height, groundLevelY);

    // Track collisions to show FN during bounces (static and dynamic bodies)
    Matter.Events.on(engine, "collisionStart", (event) => {
      const pairs = event.pairs;
      for (const pair of pairs) {
        const { bodyA, bodyB } = pair;
        // Check if selected body is involved in collision with any body
        if (selectedBodyRef.current && (bodyA === selectedBodyRef.current || bodyB === selectedBodyRef.current)) {
          const otherBody = bodyA === selectedBodyRef.current ? bodyB : bodyA;
          // Track collision with static bodies (ground/walls) or dynamic bodies (object-to-object)
          if (otherBody === ground || wallsRef.current.includes(otherBody) || !otherBody.isStatic) {
            const pairId = `${Math.min(bodyA.id, bodyB.id)}-${Math.max(bodyA.id, bodyB.id)}`;
            collisionPairsRef.current.add(pairId);
          }
        }
      }
    });

    Matter.Events.on(engine, "collisionEnd", (event) => {
      const pairs = event.pairs;
      for (const pair of pairs) {
        const pairId = `${Math.min(pair.bodyA.id, pair.bodyB.id)}-${Math.max(pair.bodyA.id, pair.bodyB.id)}`;
        collisionPairsRef.current.delete(pairId);
      }
    });

    // Keep spring strictly on a straight line: endpoint can only move in/out (compress/extend), never swing
    Matter.Events.on(engine, "beforeUpdate", () => {
      for (const [springId, endpointBody] of Array.from(springEndpointsRef.current.entries())) {
        const springObj = objectsMapRef.current.get(springId);
        if (!springObj || springObj.type !== "spring") continue;
        const anchorBody = springObj.body;
        const restLength = springObj.restLength ?? 100;
        const angle = springObj.springAngle ?? 0;
        const ax = anchorBody.position.x;
        const ay = anchorBody.position.y;
        const dx = Math.cos(angle);
        const dy = Math.sin(angle);
        const ex = endpointBody.position.x;
        const ey = endpointBody.position.y;
        const vx = ex - ax;
        const vy = ey - ay;
        const t = vx * dx + vy * dy;
        const tClamped = Math.max(0, Math.min(restLength * 1.3, t));
        Matter.Body.setPosition(endpointBody, { x: ax + tClamped * dx, y: ay + tClamped * dy });
        const vel = endpointBody.velocity;
        const vAlong = vel.x * dx + vel.y * dy;
        Matter.Body.setVelocity(endpointBody, { x: vAlong * dx, y: vAlong * dy });
        Matter.Body.setAngularVelocity(endpointBody, 0);
        Matter.Body.setAngle(endpointBody, 0);
      }
    });

    // Mouse drag
    const mouse = Matter.Mouse.create(render.canvas);
    const mouseConstraint = Matter.MouseConstraint.create(engine, {
      mouse,
      constraint: {
        stiffness: 0.2,
        render: { visible: false },
      },
      // Allow dragging static bodies (like fixed ramps)
    });
    Matter.World.add(engine.world, mouseConstraint);

    // Store mouse constraint ref
    mouseConstraintRef.current = mouseConstraint;

    // Track if mouse constraint is active to prevent click conflicts
    let mouseConstraintActive = false;
    Matter.Events.on(mouseConstraint, "startdrag", () => {
      isDraggingRef.current = true;
      mouseConstraintActive = true;
      onDragChange?.(true);
    });
    // Track when drag just ended to prevent immediate deselection
    let dragJustEnded = false;
    let dragEndTime = 0;

    Matter.Events.on(mouseConstraint, "enddrag", () => {
      isDraggingRef.current = false;
      mouseConstraintActive = false;
      onDragChange?.(false);
      dragJustEnded = true;
      dragEndTime = Date.now();
      // Reset total energy at release - use body from constraint or selected (constraint may clear body before event)
      const draggedBody = mouseConstraint.body || selectedBodyRef.current;
      if (draggedBody && onDragEnd) {
        const mass = draggedBody.mass;
        const vel = draggedBody.velocity;
        const speed = Math.sqrt(vel.x * vel.x + vel.y * vel.y);
        const pos = draggedBody.position;
        const Ek = 0.5 * mass * speed * speed;
        const bottomY = draggedBody.bounds?.max?.y ?? pos.y;
        const h = Math.max(0, groundLevelY - bottomY);
        const Ep = mass * Math.abs(engine.world.gravity.y) * h;
        onDragEnd(Ek + Ep, { x: pos.x, y: pos.y }, { x: vel.x, y: vel.y });
      }
      setTimeout(() => {
        dragJustEnded = false;
      }, 300); // Prevent deselection for 300ms after drag ends
    });

    // Click detection - simpler approach
    const handleCanvasClick = (e: MouseEvent) => {
      if (!render.canvas || !onObjectSelect) return;
      
      // Don't handle if we just finished dragging (wait a bit to prevent accidental deselection)
      if (dragJustEnded && Date.now() - dragEndTime < 500) {
        return;
      }

      const rect = render.canvas.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;

      // Use Query.point to find which body is at the click position
      const bodiesAtPoint = Matter.Query.point(
        engine.world.bodies,
        { x, y }
      );

      // Find the first body with a physicsId (exclude ground and walls)
      let clickedBody = bodiesAtPoint.find(
        (body) =>
          body !== ground &&
          !wallsRef.current.includes(body) &&
          (body as any).physicsId
      );
      // Spring endpoints are not in bodiesRef by id (anchor is); check spring endpoints
      if (!clickedBody) {
        for (const [, endpointBody] of Array.from(springEndpointsRef.current.entries())) {
          if (Matter.Query.point([endpointBody], { x, y }).length > 0) {
            clickedBody = endpointBody;
            break;
          }
        }
      }

      if (clickedBody) {
        const objId = (clickedBody as any).isSpringEndpoint ? (clickedBody as any).springId : (clickedBody as any).physicsId;
        const obj = objectsMapRef.current.get(objId);
        if (obj) {
          // Spring: show selection on fixed end (anchor), not endpoint
          if (obj.type === "spring") {
            selectedBodyRef.current = obj.body;
            onObjectSelect(obj);
            return;
          }
          // Check for unconnected rope - clicking an object connects it
          const unconnectedRope = Array.from(objectsMapRef.current.values()).find(
            (o) => o.type === "rope" && !o.connectedObjectId
          );
          if (unconnectedRope && obj.type !== "rope") {
            onRopeConnectToObject?.(unconnectedRope.id, obj.id);
            return;
          }
          // Rope anchor clicked -> if connected, select connected object for display; else select rope (to move/delete)
          if (obj.type === "rope") {
            if (obj.connectedObjectId) {
              const connectedObj = objectsMapRef.current.get(obj.connectedObjectId);
              if (connectedObj) {
                selectedBodyRef.current = connectedObj.body;
                onObjectSelect(connectedObj);
                return;
              }
            }
            selectedBodyRef.current = clickedBody;
            onObjectSelect(obj);
            return;
          }
          selectedBodyRef.current = clickedBody;
          onObjectSelect(obj);
        }
      }
      // Don't deselect when clicking empty space - keep object selected after throwing
    };

    render.canvas.addEventListener("click", handleCanvasClick);

    // Helper function to draw arrow (longer and clearer)
    const drawArrow = (
      ctx: CanvasRenderingContext2D,
      fromX: number,
      fromY: number,
      toX: number,
      toY: number,
      color: string,
      label?: string
    ) => {
      ctx.strokeStyle = color;
      ctx.fillStyle = color;
      ctx.lineWidth = 3; // Thicker line

      // Draw line
      ctx.beginPath();
      ctx.moveTo(fromX, fromY);
      ctx.lineTo(toX, toY);
      ctx.stroke();

      // Draw arrowhead (larger)
      const angle = Math.atan2(toY - fromY, toX - fromX);
      const arrowLength = 18;
      const arrowWidth = 10;

      ctx.beginPath();
      ctx.moveTo(toX, toY);
      ctx.lineTo(
        toX - arrowLength * Math.cos(angle - Math.PI / 6),
        toY - arrowLength * Math.sin(angle - Math.PI / 6)
      );
      ctx.lineTo(
        toX - arrowLength * Math.cos(angle + Math.PI / 6),
        toY - arrowLength * Math.sin(angle + Math.PI / 6)
      );
      ctx.closePath();
      ctx.fill();

      // Draw label (larger and clearer)
      if (label) {
        ctx.font = "bold 14px Arial";
        ctx.fillStyle = color;
        ctx.strokeStyle = "#000000";
        ctx.lineWidth = 3;
        // Draw text with outline for visibility
        const labelX = toX + 20 * Math.cos(angle);
        const labelY = toY + 20 * Math.sin(angle);
        ctx.strokeText(label, labelX, labelY);
        ctx.fillText(label, labelX, labelY);
      }
    };

    // Custom render to draw force diagrams and ropes
    Matter.Events.on(render, "afterRender", () => {
      if (!render.canvas || !engineRef.current) return;

      const ctx = render.canvas.getContext("2d");
      if (!ctx) return;

      // Draw ropes (lines from anchor to connected object)
      for (const obj of Array.from(objectsMapRef.current.values())) {
        if (obj.type === "rope" && obj.connectedObjectId) {
          const connectedBody = bodiesRef.current.get(obj.connectedObjectId);
          if (connectedBody) {
            const posA = obj.body.position;
            const posB = connectedBody.position;
            ctx.strokeStyle = "#a78bfa";
            ctx.lineWidth = 4;
            ctx.setLineDash([]);
            ctx.beginPath();
            ctx.moveTo(posA.x, posA.y);
            ctx.lineTo(posB.x, posB.y);
            ctx.stroke();
          }
        }
      }

      // Draw springs (coil from fixed anchor to free endpoint)
      for (const obj of Array.from(objectsMapRef.current.values())) {
        if (obj.type === "spring") {
          const anchorPos = obj.body.position;
          const endpointBody = springEndpointsRef.current.get(obj.id);
          if (!endpointBody) continue;
          const endPos = endpointBody.position;
          const dx = endPos.x - anchorPos.x;
          const dy = endPos.y - anchorPos.y;
          const len = Math.sqrt(dx * dx + dy * dy) || 1;
          const ux = dx / len;
          const uy = dy / len;
          const perpX = -uy;
          const perpY = ux;
          const coils = 8;
          const amplitude = 6;
          ctx.strokeStyle = "#22c55e";
          ctx.lineWidth = 4;
          ctx.setLineDash([]);
          ctx.beginPath();
          ctx.moveTo(anchorPos.x, anchorPos.y);
          for (let i = 1; i <= 24; i++) {
            const t = i / 24;
            const wave = Math.sin(t * coils * Math.PI * 2) * amplitude;
            const px = anchorPos.x + dx * t + perpX * wave;
            const py = anchorPos.y + dy * t + perpY * wave;
            ctx.lineTo(px, py);
          }
          ctx.lineTo(endPos.x, endPos.y);
          ctx.stroke();
          // Fixed end: small filled circle (anchor)
          ctx.fillStyle = "#166534";
          ctx.beginPath();
          ctx.arc(anchorPos.x, anchorPos.y, 10, 0, Math.PI * 2);
          ctx.fill();
          ctx.strokeStyle = "#22c55e";
          ctx.lineWidth = 2;
          ctx.stroke();
          // Free end: circle (compressible side)
          ctx.fillStyle = "#22c55e";
          ctx.beginPath();
          ctx.arc(endPos.x, endPos.y, 10, 0, Math.PI * 2);
          ctx.fill();
          ctx.strokeStyle = "#15803d";
          ctx.stroke();
        }
      }

      // Draw force diagram for selected object
      if (selectedBodyRef.current && !isDraggingRef.current) {
        const body = selectedBodyRef.current;
        const objId = (body as any).physicsId;
        const obj = objId ? objectsMapRef.current.get(objId) : null;
        
        // Skip force diagrams for fixed objects, unconnected ropes, and springs (spring has its own UI)
        if (obj && (obj.fixed === true || (obj.type === "rope" && !obj.connectedObjectId) || obj.type === "spring")) {
          // Don't draw force diagrams
        } else {
          const pos = body.position;
          const mass = body.mass;

        // Use collision events and query to find contacts (static and dynamic bodies)
        const staticBodies = [ground, ...wallsRef.current].filter(Boolean);
        const allBodies = engine.world.bodies.filter(b => b !== body && (b as any).physicsId);
        let normalX = 0;
        let normalY = 0;
        let hasContact = false;
        let contactBodies: Matter.Body[] = [];
        let rampContact: Matter.Body | null = null;

        // Find ALL contact bodies (not just the first one)
        // Check collision pairs first (from collision events) - check static bodies
        for (const staticBody of staticBodies) {
          const pairId1 = `${Math.min(body.id, staticBody.id)}-${Math.max(body.id, staticBody.id)}`;
          if (collisionPairsRef.current.has(pairId1)) {
            hasContact = true;
            contactBodies.push(staticBody);
          }
        }

        // Check collision pairs with dynamic bodies (object-to-object, including ramps)
        for (const otherBody of allBodies) {
          const pairId1 = `${Math.min(body.id, otherBody.id)}-${Math.max(body.id, otherBody.id)}`;
          if (collisionPairsRef.current.has(pairId1)) {
            hasContact = true;
            contactBodies.push(otherBody);
            // Check if this is a ramp
            const otherObjId = (otherBody as any).physicsId;
            const otherObj = otherObjId ? objectsMapRef.current.get(otherObjId) : null;
            if (otherObj && otherObj.type === "ramp") {
              rampContact = otherBody;
            }
          }
        }

        // Also check current collisions as backup
        if (!hasContact) {
          for (const staticBody of staticBodies) {
            const contacts = Matter.Query.collides(body, [staticBody]);
            if (contacts.length > 0) {
              hasContact = true;
              if (!contactBodies.includes(staticBody)) {
                contactBodies.push(staticBody);
              }
            }
          }
        }

        // Also check dynamic body collisions as backup
        for (const otherBody of allBodies) {
          const contacts = Matter.Query.collides(body, [otherBody]);
          if (contacts.length > 0) {
            hasContact = true;
            if (!contactBodies.includes(otherBody)) {
              contactBodies.push(otherBody);
            }
            // Check if this is a ramp
            const otherObjId = (otherBody as any).physicsId;
            const otherObj = otherObjId ? objectsMapRef.current.get(otherObjId) : null;
            if (otherObj && otherObj.type === "ramp" && !rampContact) {
              rampContact = otherBody;
            }
          }
        }

        // Determine normal direction based on which surface we're touching
        // Priority: ramp > ground/wall > other objects
        if (hasContact && contactBodies.length > 0) {
          const gravityY = engine.world.gravity.y;
          
          // If touching a ramp, calculate normal perpendicular to ramp surface
          if (rampContact) {
            const rampObjId = (rampContact as any).physicsId;
            const rampObj = rampObjId ? objectsMapRef.current.get(rampObjId) : null;
            
            if (rampObj && rampObj.type === "ramp") {
              // Calculate ramp surface normal (perpendicular to the sloped surface)
              // Ramp is a right triangle: vertices are at (-length/2, height/2), (length/2, height/2), (length/2, -height/2)
              // The sloped edge is from (-length/2, height/2) to (length/2, -height/2)
              // Surface vector: (length, -height)
              // Normal vector (perpendicular, pointing outward): (height, length) normalized
              const rampLength = rampObj.length || 120;
              const rampHeight = rampObj.height || 40;
              const rampAngle = rampContact.angle; // Ramp's rotation angle
              
              // Calculate surface direction vector (along the slope)
              // In local coordinates: from bottom-left to top-right
              const surfaceDirX = rampLength;
              const surfaceDirY = -rampHeight;
              const surfaceLength = Math.sqrt(surfaceDirX * surfaceDirX + surfaceDirY * surfaceDirY);
              
              // Normal to surface (perpendicular, pointing up from surface)
              // Rotate 90 degrees counterclockwise: (-surfaceDirY, surfaceDirX)
              let localNormalX = -surfaceDirY / surfaceLength;
              let localNormalY = surfaceDirX / surfaceLength;
              
              // Rotate normal by ramp's angle
              const cos = Math.cos(rampAngle);
              const sin = Math.sin(rampAngle);
              normalX = localNormalX * cos - localNormalY * sin;
              normalY = localNormalX * sin + localNormalY * cos;
              
              // Make sure normal points away from ramp (toward the object)
              const dx = body.position.x - rampContact.position.x;
              const dy = body.position.y - rampContact.position.y;
              const dot = normalX * dx + normalY * dy;
              if (dot < 0) {
                normalX = -normalX;
                normalY = -normalY;
              }
            }
          } else {
            // No ramp contact - check for ground/wall contact
            let foundGroundWall = false;
            for (const contactBody of contactBodies) {
              if (contactBody === ground) {
                // On ground - normal force opposes gravity (up if gravity down, down if gravity up)
                normalX = 0;
                normalY = gravityY >= 0 ? -1 : 1;
                foundGroundWall = true;
                break;
              } else if (wallsRef.current.includes(contactBody)) {
                // On a wall - determine which wall
                const wallIndex = wallsRef.current.indexOf(contactBody);
                if (wallIndex === 0) {
                  // Left wall - normal points right
                  normalX = 1;
                  normalY = 0;
                } else if (wallIndex === 1) {
                  // Right wall - normal points left
                  normalX = -1;
                  normalY = 0;
                } else if (wallIndex === 2) {
                  // Top wall (roof) - normal opposes gravity
                  normalX = 0;
                  normalY = gravityY >= 0 ? -1 : 1;
                }
                foundGroundWall = true;
                break;
              }
            }
            
            // If no ground/wall, use object-to-object normal
            if (!foundGroundWall && contactBodies.length > 0) {
              const contactBody = contactBodies[0];
              const dx = body.position.x - contactBody.position.x;
              const dy = body.position.y - contactBody.position.y;
              const dist = Math.sqrt(dx * dx + dy * dy);
              if (dist > 0) {
                normalX = dx / dist;
                normalY = dy / dist;
              } else {
                // Fallback if positions are same
                normalX = 1;
                normalY = 0;
              }
            }
          }
        }

        // Calculate forces
        const gravityForce = Math.abs(engine.world.gravity.y * mass);
        const velocity = body.velocity;
        const speed = Math.sqrt(velocity.x * velocity.x + velocity.y * velocity.y);
        
        // Calculate actual force values for inspector
        const FgX = 0;
        const FgY = engine.world.gravity.y * mass;
        const FgTotal = Math.abs(FgY);
        
        // Calculate normal force magnitude (opposes gravity component perpendicular to surface)
        let FnX = 0;
        let FnY = 0;
        let FnTotal = 0;
        if (hasContact && (normalX !== 0 || normalY !== 0)) {
          // Normal force magnitude equals gravity component along normal
          // For objects on ground: FN = mg (when gravity is down)
          // For objects on ramps/walls: FN = mg * cos(angle) where angle is between gravity and normal
          // Calculate dot product of gravity and normal to get component
          const gravityAlongNormal = FgX * normalX + FgY * normalY;
          
          // If gravity and normal are in opposite directions (normal opposes gravity), use positive magnitude
          // If they're in same direction, normal force should still oppose gravity
          FnTotal = Math.abs(gravityAlongNormal);
          FnX = normalX * FnTotal;
          FnY = normalY * FnTotal;
          
          // Special case: if on ground (normal is vertical) and not on ramp, ensure it equals weight
          if (contactBodies.includes(ground) && !rampContact) {
            FnTotal = Math.abs(FgY);
            FnX = 0;
            FnY = -FgY; // Opposes gravity
          }
        }
        
        // Calculate friction (opposes velocity when in contact)
        // Ff = μ * FN where μ is effective coefficient between object and surface
        // Matter.js uses geometric mean: μ_eff = sqrt(μ_object * μ_surface)
        let FfX = 0;
        let FfY = 0;
        let FfTotal = 0;
        if (hasContact && speed > 0.01 && FnTotal > 0) {
          const objectFriction = body.friction ?? 0.2;
          const surfaceFriction = rampContact
            ? (rampContact.friction ?? 0.5)
            : 0.3; // Ground/walls
          const frictionCoeff = Math.sqrt(objectFriction * surfaceFriction);
          FfTotal = frictionCoeff * FnTotal;
          if (speed > 0) {
            // Friction opposes velocity direction
            const velDirX = velocity.x / speed;
            const velDirY = velocity.y / speed;
            FfX = -velDirX * FfTotal;
            FfY = -velDirY * FfTotal;
          }
        }
        
        // Calculate air resistance (proportional to speed squared)
        let FairX = 0;
        let FairY = 0;
        const airResistanceCoeff = 0.001;
        const speedSquared = speed * speed;
        const airResistanceMagnitude = airResistanceCoeff * speedSquared;
        if (speed > 0) {
          const velDirX = velocity.x / speed;
          const velDirY = velocity.y / speed;
          FairX = -velDirX * airResistanceMagnitude;
          FairY = -velDirY * airResistanceMagnitude;
        }
        const FairTotal = Math.sqrt(FairX * FairX + FairY * FairY);

        // Force tension (Ft) - when object is connected to a rope, Ft points toward anchor (center of rope)
        let FtX = 0;
        let FtY = 0;
        let FtTotal = 0;
        let towardCenterX = 0;
        let towardCenterY = 0;
        const ropeWithThisObject = Array.from(objectsMapRef.current.values()).find(
          (o) => o.type === "rope" && o.connectedObjectId === objId
        );
        if (ropeWithThisObject && ropeWithThisObject.connectedObjectId) {
          const anchorBody = ropeWithThisObject.body;
          const anchorPos = anchorBody.position;
          const dx = anchorPos.x - pos.x;
          const dy = anchorPos.y - pos.y;
          const L = Math.sqrt(dx * dx + dy * dy);
          if (L > 1) {
            towardCenterX = dx / L;
            towardCenterY = dy / L;
            const g = Math.abs(engine.world.gravity.y);
            const FtMag = mass * (g + (speed * speed) / Math.max(L, 1));
            FtTotal = FtMag;
            FtX = towardCenterX * FtTotal;
            FtY = towardCenterY * FtTotal;
          }
        }

        // Spring force (Fs) - when object is in contact with a spring endpoint
        let FsX = 0;
        let FsY = 0;
        let FsTotal = 0;
        const springContact = contactBodies.find((b) => (b as any).isSpringEndpoint);
        if (springContact) {
          const springId = (springContact as any).springId;
          const springObj = springId ? objectsMapRef.current.get(springId) : null;
          if (springObj && springObj.type === "spring") {
            const anchorPos = springObj.body.position;
            const endPos = springContact.position;
            const dx = endPos.x - anchorPos.x;
            const dy = endPos.y - anchorPos.y;
            const currentLength = Math.sqrt(dx * dx + dy * dy) || 1;
            const restLength = springObj.restLength ?? 100;
            const compression = Math.max(0, restLength - currentLength);
            const k = springObj.springStiffness ?? SPRING_STIFFNESS;
            const kScale = 0.5; // scale stiffness to N-like units
            FsTotal = k * compression * kScale * 10;
            if (currentLength > 0.1) {
              const dirX = dx / currentLength;
              const dirY = dy / currentLength;
              FsX = dirX * FsTotal;
              FsY = dirY * FsTotal;
            }
          }
        }

        // Check if a force points almost entirely toward rope center (circular motion)
        const forcePointsTowardCenter = (fx: number, fy: number, total: number) => {
          if (total < 0.01 || (towardCenterX === 0 && towardCenterY === 0)) return false;
          const dot = (fx / total) * towardCenterX + (fy / total) * towardCenterY;
          return dot > 0.9;
        };

        // Store force data for inspector (with direction notation)
        const forceData: Record<string, unknown> = {
          Fg: { x: FgX, y: FgY, total: FgTotal, direction: formatForceDirection(FgX, FgY), isCircular: forcePointsTowardCenter(FgX, FgY, FgTotal) },
          Fn: { x: FnX, y: FnY, total: FnTotal, direction: formatForceDirection(FnX, FnY), isCircular: forcePointsTowardCenter(FnX, FnY, FnTotal) },
          Ff: { x: FfX, y: FfY, total: FfTotal, direction: formatForceDirection(FfX, FfY), isCircular: forcePointsTowardCenter(FfX, FfY, FfTotal) },
          Fair: { x: FairX, y: FairY, total: FairTotal, direction: formatForceDirection(FairX, FairY), isCircular: forcePointsTowardCenter(FairX, FairY, FairTotal) },
          Ft: { x: FtX, y: FtY, total: FtTotal, direction: formatForceDirection(FtX, FtY), isCircular: !!ropeWithThisObject },
        };
        if (FsTotal > 0.01) {
          forceData.Fs = { x: FsX, y: FsY, total: FsTotal, direction: formatForceDirection(FsX, FsY) };
        }
        forceDataRef.current = forceData as typeof forceDataRef.current;
        if (onForceDataUpdate) {
          onForceDataUpdate(forceData);
        }

        // Draw Fg (gravity force) - direction depends on gravity sign
        const fgLength = 80; // Fixed length for clarity
        const gravityDir = engine.world.gravity.y >= 0 ? 1 : -1; // 1 = down, -1 = up
        drawArrow(ctx, pos.x, pos.y, pos.x, pos.y + fgLength * gravityDir, "#ff0000", "Fg");

        // Draw FN (normal force) - only when in contact with surfaces
        if (hasContact) {
          const fnLength = 80; // Same length as Fg for balance
          const fnX = pos.x + normalX * fnLength;
          const fnY = pos.y + normalY * fnLength;
          drawArrow(ctx, pos.x, pos.y, fnX, fnY, "#00ff00", "FN");
        }

        // Draw Ft (tension) - when connected to rope, always toward anchor (center of rope)
        if (FtTotal > 0.1) {
          const ftLength = 80;
          const ftX = pos.x + (FtX / FtTotal) * ftLength;
          const ftY = pos.y + (FtY / FtTotal) * ftLength;
          drawArrow(ctx, pos.x, pos.y, ftX, ftY, "#a78bfa", "Ft");
        }

        // Draw Fs (spring force) - when in contact with spring endpoint
        if (FsTotal > 0.1) {
          const fsLength = 80;
          const fsX = pos.x + (FsX / FsTotal) * fsLength;
          const fsY = pos.y + (FsY / FsTotal) * fsLength;
          drawArrow(ctx, pos.x, pos.y, fsX, fsY, "#22c55e", "Fs");
        }

        // Draw friction and/or air resistance
        // Friction: when in contact with any surface (static or dynamic) and moving
        // Air resistance: when moving, but only if not in contact OR if different direction from friction
        if (speed > 0.01) {
          // Calculate velocity direction (opposite direction for resistance forces)
          const velDirX = -velocity.x / speed; // Negative because forces oppose velocity
          const velDirY = -velocity.y / speed;
          
          // Friction: opposes velocity when in contact
          let showFriction = false;
          let frictionX = 0;
          let frictionY = 0;
          
          if (hasContact) {
            const frictionLength = 60; // Fixed length for friction
            frictionX = pos.x + velDirX * frictionLength;
            frictionY = pos.y + velDirY * frictionLength;
            showFriction = true;
          }
          
          // Air resistance: always opposes velocity
          // Only show if not in contact, OR if friction and air resistance are in different directions
          let showAirResistance = false;
          let airX = 0;
          let airY = 0;
          
          if (!hasContact) {
            // Not in contact - always show air resistance
            showAirResistance = true;
            const minLength = 30;
            const speedBasedLength = Math.min(speed * 10, 50);
            const airResistanceLength = Math.max(minLength, speedBasedLength);
            airX = pos.x + velDirX * airResistanceLength;
            airY = pos.y + velDirY * airResistanceLength;
          } else if (hasContact && showFriction) {
            // In contact - check if friction and air resistance are in same direction
            const minLength = 30;
            const speedBasedLength = Math.min(speed * 10, 50);
            const airResistanceLength = Math.max(minLength, speedBasedLength);
            airX = pos.x + velDirX * airResistanceLength;
            airY = pos.y + velDirY * airResistanceLength;
            
            // Calculate dot product to check if forces are in same direction
            const frictionVecX = frictionX - pos.x;
            const frictionVecY = frictionY - pos.y;
            const airVecX = airX - pos.x;
            const airVecY = airY - pos.y;
            
            const frictionMag = Math.sqrt(frictionVecX * frictionVecX + frictionVecY * frictionVecY);
            const airMag = Math.sqrt(airVecX * airVecX + airVecY * airVecY);
            
            if (frictionMag > 0 && airMag > 0) {
              const dotProduct = (frictionVecX * airVecX + frictionVecY * airVecY) / (frictionMag * airMag);
              // If dot product > 0.9, they're in same direction - only show friction
              // If dot product <= 0.9, they're different - show both
              if (dotProduct < 0.9) {
                showAirResistance = true;
              }
            }
          }
          
          // Draw forces
          if (showFriction) {
            drawArrow(ctx, pos.x, pos.y, frictionX, frictionY, "#ffaa00", "Ff");
          }
          
          if (showAirResistance) {
            drawArrow(ctx, pos.x, pos.y, airX, airY, "#ff8800", "Fair");
          }
        }
        } // End of force diagram drawing (closing the else block for ramp check)
        
        // Draw selection outline (yellow) - always show for selected objects
        const pos = body.position;
        ctx.strokeStyle = "#ffff00";
        ctx.lineWidth = 3;
        ctx.setLineDash([5, 5]);
        if (body.circleRadius) {
          ctx.beginPath();
          ctx.arc(pos.x, pos.y, body.circleRadius + 5, 0, Math.PI * 2);
          ctx.stroke();
        } else {
          // Draw centered outline around the body
          const vertices = body.vertices;
          const offset = 5; // Offset distance
          ctx.beginPath();
          // Calculate normal vectors for each edge and offset
          for (let i = 0; i < vertices.length; i++) {
            const v1 = vertices[i];
            const v2 = vertices[(i + 1) % vertices.length];
            
            // Calculate edge direction
            const dx = v2.x - v1.x;
            const dy = v2.y - v1.y;
            const len = Math.sqrt(dx * dx + dy * dy);
            
            // Normal vector (perpendicular, pointing outward)
            const nx = -dy / len;
            const ny = dx / len;
            
            // Offset point
            const offsetX = v1.x + nx * offset;
            const offsetY = v1.y + ny * offset;
            
            if (i === 0) {
              ctx.moveTo(offsetX, offsetY);
            } else {
              ctx.lineTo(offsetX, offsetY);
            }
          }
          ctx.closePath();
          ctx.stroke();
        }
        ctx.setLineDash([]);
      } else if (selectedBodyRef.current && isDraggingRef.current) {
        // Just show selection outline when dragging (grey, no forces)
        const body = selectedBodyRef.current;
        const pos = body.position;
        ctx.strokeStyle = "#888888"; // Grey when dragging
        ctx.lineWidth = 3;
        ctx.setLineDash([5, 5]);
        if (body.circleRadius) {
          ctx.beginPath();
          ctx.arc(pos.x, pos.y, body.circleRadius + 5, 0, Math.PI * 2);
          ctx.stroke();
        } else {
          // Draw centered outline around the body
          const vertices = body.vertices;
          const offset = 5; // Offset distance
          ctx.beginPath();
          // Calculate normal vectors for each edge and offset
          for (let i = 0; i < vertices.length; i++) {
            const v1 = vertices[i];
            const v2 = vertices[(i + 1) % vertices.length];
            
            // Calculate edge direction
            const dx = v2.x - v1.x;
            const dy = v2.y - v1.y;
            const len = Math.sqrt(dx * dx + dy * dy);
            
            // Normal vector (perpendicular, pointing outward)
            const nx = -dy / len;
            const ny = dx / len;
            
            // Offset point
            const offsetX = v1.x + nx * offset;
            const offsetY = v1.y + ny * offset;
            
            if (i === 0) {
              ctx.moveTo(offsetX, offsetY);
            } else {
              ctx.lineTo(offsetX, offsetY);
            }
          }
          ctx.closePath();
          ctx.stroke();
        }
        ctx.setLineDash([]);
      }

      // Report spring data for inspector (elastic PE, compression)
      if (onSpringDataUpdate && springEndpointsRef.current.size > 0) {
        const springData: Record<string, { compression: number; elasticPE: number; currentLength: number; restLength: number }> = {};
        for (const [springId, endpointBody] of Array.from(springEndpointsRef.current.entries())) {
          const springObj = objectsMapRef.current.get(springId);
          if (!springObj || springObj.type !== "spring") continue;
          const anchorPos = springObj.body.position;
          const endPos = endpointBody.position;
          const dx = endPos.x - anchorPos.x;
          const dy = endPos.y - anchorPos.y;
          const currentLength = Math.sqrt(dx * dx + dy * dy);
          const restLength = springObj.restLength ?? 100;
          const compression = Math.max(0, restLength - currentLength);
          const k = springObj.springStiffness ?? SPRING_STIFFNESS;
          const elasticPE = 0.5 * k * 10 * compression * compression; // E = (1/2) k x^2
          springData[springId] = { compression, elasticPE, currentLength, restLength };
        }
        onSpringDataUpdate(springData);
      }
    });

    // Handle drop from toolbox
    const handleDrop = (e: DragEvent) => {
      e.preventDefault();
      if (!render.canvas || !onAddObject) return;

      const rect = render.canvas.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;

      const type = e.dataTransfer?.getData("objectType") as "box" | "ball" | "ramp" | "rope" | "spring";
      if (type) {
        onAddObject(type, x, y);
      }
    };

    const handleDragOver = (e: DragEvent) => {
      e.preventDefault();
    };

    render.canvas.addEventListener("drop", handleDrop);
    render.canvas.addEventListener("dragover", handleDragOver);

    // Run with smaller time step to prevent tunneling
    Matter.Render.run(render);
    const runner = Matter.Runner.create({
      delta: 1000 / 120, // 120 FPS for better collision detection
    });
    runnerRef.current = runner;
    Matter.Runner.run(runner, engine);

    // Handle resize (basic)
    const handleResize = () => {
      if (!sceneRef.current || !renderRef.current || !engineRef.current) return;
      const newW = sceneRef.current.clientWidth || width;
      const newH = sceneRef.current.clientHeight || height;

      renderRef.current.options.width = newW;
      renderRef.current.options.height = newH;
      renderRef.current.canvas.width = newW;
      renderRef.current.canvas.height = newH;

      // Recreate ground and walls to match new size
      if (groundRef.current) {
        Matter.World.remove(engineRef.current.world, groundRef.current);
      }
      wallsRef.current.forEach((wall) => {
        Matter.World.remove(engineRef.current!.world, wall);
      });

      const newGround = Matter.Bodies.rectangle(newW / 2, newH - 30, newW, 60, {
        isStatic: true,
        friction: 0.3,
        render: { fillStyle: "#1f2a44" },
      });
      groundRef.current = newGround;

      const wallThickness = 10000; // Very thick, extends outside visible area
      const leftWall = Matter.Bodies.rectangle(
        -wallThickness / 2,
        newH / 2,
        wallThickness,
        newH + wallThickness * 2,
        {
          isStatic: true,
          friction: 0.3,
          render: { fillStyle: "#1f2a44", visible: false },
          chamfer: { radius: 0 },
        }
      );
      const rightWall = Matter.Bodies.rectangle(
        newW + wallThickness / 2,
        newH / 2,
        wallThickness,
        newH + wallThickness * 2,
        {
          isStatic: true,
          friction: 0.3,
          render: { fillStyle: "#1f2a44", visible: false },
          chamfer: { radius: 0 },
        }
      );
      const topWall = Matter.Bodies.rectangle(
        newW / 2,
        -wallThickness / 2,
        newW + wallThickness * 2,
        wallThickness,
        {
          isStatic: true,
          friction: 0.3,
          render: { fillStyle: "#1f2a44", visible: false },
          chamfer: { radius: 0 },
        }
      );

      wallsRef.current = [leftWall, rightWall, topWall];
      Matter.World.add(engineRef.current.world, [newGround, leftWall, rightWall, topWall]);

      const groundLevelY = newH - 60;
      onCanvasDimensions?.(newW, newH, groundLevelY);
    };

    window.addEventListener("resize", handleResize);

    // Cleanup
    return () => {
      window.removeEventListener("resize", handleResize);
      render.canvas.removeEventListener("drop", handleDrop);
      render.canvas.removeEventListener("dragover", handleDragOver);
      render.canvas.removeEventListener("click", handleCanvasClick);

      if (renderRef.current) {
        Matter.Render.stop(renderRef.current);
        renderRef.current.canvas.remove();
      }

      if (runnerRef.current) Matter.Runner.stop(runnerRef.current);
      if (engineRef.current) Matter.World.clear(engineRef.current.world, false);
      if (engineRef.current) Matter.Engine.clear(engineRef.current);

      renderRef.current = null;
      runnerRef.current = null;
      engineRef.current = null;
      bodiesRef.current.clear();
      objectsMapRef.current.clear();
      wallsRef.current = [];
      collisionPairsRef.current.clear();
      ropeConstraintsRef.current.clear();
      springEndpointsRef.current.clear();
      springConstraintsRef.current.clear();
      lastSpringAngleRef.current.clear();
    };
  }, [onObjectSelect, onAddObject]); // onCanvasDimensions omitted - inline callback would cause reset every render

  // Sync objects from props
  useEffect(() => {
    if (!engineRef.current) return;

    // Update objects map
    objects.forEach((obj) => {
      const existingObj = objectsMapRef.current.get(obj.id);
      objectsMapRef.current.set(obj.id, obj);
      
      if (obj.type === "rope") {
        // Rope: add anchor body, create constraint when connected
        if (!bodiesRef.current.has(obj.id)) {
          (obj.body as any).physicsId = obj.id;
          bodiesRef.current.set(obj.id, obj.body);
          Matter.World.add(engineRef.current!.world, obj.body);
        }
        if (obj.connectedObjectId) {
          const connectedBody = bodiesRef.current.get(obj.connectedObjectId);
          if (connectedBody && !ropeConstraintsRef.current.has(obj.id)) {
            const constraint = Matter.Constraint.create({
              bodyA: obj.body,
              bodyB: connectedBody,
              stiffness: 1,
              length: Matter.Vector.magnitude(Matter.Vector.sub(connectedBody.position, obj.body.position)),
            });
            ropeConstraintsRef.current.set(obj.id, constraint);
            Matter.World.add(engineRef.current!.world, constraint);
          }
        }
        return;
      }

      if (obj.type === "spring") {
        const anchorBody = obj.body;
        const restLength = obj.restLength ?? 100;
        const angle = obj.springAngle ?? 0;
        const ex = anchorBody.position.x + restLength * Math.cos(angle);
        const ey = anchorBody.position.y + restLength * Math.sin(angle);
        if (!bodiesRef.current.has(obj.id)) {
          (anchorBody as any).physicsId = obj.id;
          if (anchorBody.render) (anchorBody.render as any).visible = false; // We draw fixed end in custom render
          bodiesRef.current.set(obj.id, anchorBody);
          Matter.World.add(engineRef.current!.world, anchorBody);
        }
        let endpointBody = springEndpointsRef.current.get(obj.id);
        if (!endpointBody) {
          endpointBody = Matter.Bodies.circle(ex, ey, 12, {
            restitution: 0.6,
            friction: 0.1,
            density: 0.002,
            inertia: Infinity, // No rotation - spring stays straight
            render: { fillStyle: "#22c55e", visible: false }, // We draw free end in custom render
            slop: 0,
          });
          (endpointBody as any).physicsId = obj.id;
          (endpointBody as any).isSpringEndpoint = true;
          (endpointBody as any).springId = obj.id;
          springEndpointsRef.current.set(obj.id, endpointBody);
          Matter.World.add(engineRef.current!.world, endpointBody);
        }
        const lastAngle = lastSpringAngleRef.current.get(obj.id);
        if (lastAngle !== angle) {
          Matter.Body.setPosition(endpointBody, { x: ex, y: ey });
          Matter.Body.setVelocity(endpointBody, { x: 0, y: 0 });
          Matter.Body.setAngularVelocity(endpointBody, 0);
          lastSpringAngleRef.current.set(obj.id, angle);
        }
        // Keep spring straight: zero rotation every frame so it never spins
        Matter.Body.setAngularVelocity(endpointBody, 0);
        Matter.Body.setAngle(endpointBody, 0);
        const stiffness = obj.springStiffness ?? SPRING_STIFFNESS;
        if (!springConstraintsRef.current.has(obj.id)) {
          const constraint = Matter.Constraint.create({
            bodyA: anchorBody,
            bodyB: endpointBody,
            pointA: { x: 0, y: 0 },
            pointB: { x: 0, y: 0 },
            stiffness,
            damping: SPRING_DAMPING,
            length: restLength,
          });
          springConstraintsRef.current.set(obj.id, constraint);
          Matter.World.add(engineRef.current!.world, constraint);
        } else {
          const c = springConstraintsRef.current.get(obj.id)!;
          c.stiffness = stiffness;
        }
        return;
      }
      
      if (!bodiesRef.current.has(obj.id)) {
        // New object, add to world
        (obj.body as any).physicsId = obj.id;
        bodiesRef.current.set(obj.id, obj.body);
        Matter.World.add(engineRef.current!.world, obj.body);
      } else {
        // Existing object - check for changes
        const shouldBeStatic = obj.fixed === true;
        if (obj.body.isStatic !== shouldBeStatic) {
          Matter.Body.setStatic(obj.body, shouldBeStatic);
        }
        
        // Check if dimensions changed (for ramps, boxes, balls)
        if (existingObj && (obj.length !== existingObj.length || obj.height !== existingObj.height)) {
          const pos = obj.body.position;
          const angle = obj.body.angle;
          const isStatic = obj.body.isStatic;
          const restitution = obj.body.restitution;
          const friction = obj.body.friction;
          
          // Remove old body
          Matter.World.remove(engineRef.current!.world, obj.body);
          bodiesRef.current.delete(obj.id);
          
          // Create new body with updated dimensions
          let newBody: Matter.Body;
          if (obj.type === "box") {
            newBody = Matter.Bodies.rectangle(pos.x, pos.y, obj.length || 60, obj.height || 60, {
              restitution,
              friction,
              render: { fillStyle: "#58a6ff" },
              slop: 0,
              density: 0.001,
              isStatic,
            });
          } else if (obj.type === "ball") {
            const radius = (obj.length || 56) / 2;
            newBody = Matter.Bodies.circle(pos.x, pos.y, radius, {
              restitution,
              friction,
              render: { fillStyle: "#f97316" },
              slop: 0,
              density: 0.001,
              isStatic,
            });
          } else if (obj.type === "ramp") {
            const halfLength = (obj.length || 120) / 2;
            const halfHeight = (obj.height || 40) / 2;
            const vertices = [
              { x: -halfLength, y: halfHeight },
              { x: halfLength, y: halfHeight },
              { x: halfLength, y: -halfHeight },
            ];
            newBody = Matter.Bodies.fromVertices(pos.x, pos.y, [vertices], {
              restitution,
              friction,
              render: { fillStyle: "#10b981" },
              slop: 0,
              density: 0.001,
              isStatic,
            });
          } else {
            newBody = obj.body; // Fallback
          }
          
          // Set angle and update object
          Matter.Body.setAngle(newBody, angle);
          obj.body = newBody;
          (newBody as any).physicsId = obj.id;
          bodiesRef.current.set(obj.id, newBody);
          Matter.World.add(engineRef.current!.world, newBody);
          
          // Update selected body if this is the selected object
          if (selectedBodyRef.current === obj.body) {
            selectedBodyRef.current = newBody;
          }
        }
      }
    });

    // Remove objects that are no longer in the list
    const currentIds = new Set(objects.map((o) => o.id));
    for (const [id, body] of Array.from(bodiesRef.current.entries())) {
      if (!currentIds.has(id) && id !== "ground") {
        const ropeConstraint = ropeConstraintsRef.current.get(id);
        if (ropeConstraint) {
          Matter.World.remove(engineRef.current.world, ropeConstraint);
          ropeConstraintsRef.current.delete(id);
        }
        const springEndpoint = springEndpointsRef.current.get(id);
        const springConstraint = springConstraintsRef.current.get(id);
        if (springEndpoint) {
          Matter.World.remove(engineRef.current.world, springEndpoint);
          springEndpointsRef.current.delete(id);
        }
        if (springConstraint) {
          Matter.World.remove(engineRef.current.world, springConstraint);
          springConstraintsRef.current.delete(id);
        }
        lastSpringAngleRef.current.delete(id);
        Matter.World.remove(engineRef.current.world, body);
        bodiesRef.current.delete(id);
        objectsMapRef.current.delete(id);
      }
    }
  }, [objects]);

  // Update selected body highlight
  useEffect(() => {
    if (selectedObjectId) {
      const body = bodiesRef.current.get(selectedObjectId);
      selectedBodyRef.current = body || null;
    } else {
      selectedBodyRef.current = null;
    }
  }, [selectedObjectId]);

  // Update gravity
  useEffect(() => {
    if (engineRef.current) {
      engineRef.current.world.gravity.y = gravityY;
    }
  }, [gravityY]);

  return <div ref={sceneRef} style={{ width: "100%", height: "100%" }} />;
}
