import React, { useState, useCallback, useEffect, useRef } from "react";
import {
  Box,
  Flex,
  Heading,
  Slider,
  SliderTrack,
  SliderFilledTrack,
  SliderThumb,
  Text,
  VStack,
  HStack,
  Button,
  Divider,
  Badge,
  Input,
  Accordion,
  AccordionItem,
  AccordionButton,
  AccordionPanel,
  AccordionIcon,
  Checkbox,
} from "@chakra-ui/react";
import PhysicsWorld, { PhysicsObject } from "./components/PhysicsWorld";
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

export default function App() {
  const [gravityY, setGravityY] = useState(1);
  const [gravityInput, setGravityInput] = useState("1");
  
  // Use gravity directly (no conversion needed)
  const internalGravityY = gravityY;
  const [selectedObject, setSelectedObject] = useState<PhysicsObject | null>(null);
  
  // Input states for base properties (like gravity input)
  const [massInput, setMassInput] = useState<string>("");
  const [frictionInput, setFrictionInput] = useState<string>("");
  const [lengthInput, setLengthInput] = useState<string>("");
  const [heightInput, setHeightInput] = useState<string>("");
  const [springStiffnessInput, setSpringStiffnessInput] = useState<string>("0.08");
  const [objects, setObjects] = useState<PhysicsObject[]>([]);
  const initializedRef = useRef(false);
  const startTimeRef = useRef<number | null>(null);
  const [forceData, setForceData] = useState<any>(null);
  const forceDataRef = useRef<any>(null); // Ref so updateData interval always gets latest
  const [canvasHeight, setCanvasHeight] = useState<number>(600);
  const [groundLevelY, setGroundLevelY] = useState<number>(540); // y where Ep=0 (top of ground), default height-60
  const initialEnergyRef = useRef<number | null>(null); // E when object released (for conservation)
  const isDraggingRef = useRef<boolean>(false);
  const [isDragging, setIsDragging] = useState(false);
  const releasePositionRef = useRef<{ x: number; y: number } | null>(null);
  const initialVelocityRef = useRef<{ x: number; y: number } | null>(null);
  const lastSpringContactTimeRef = useRef<number>(0); // when Fs > 0, so we can show "launched from spring" for 2s after
  const springDataRef = useRef<Record<string, { compression: number; elasticPE: number; currentLength: number; restLength: number }>>({});
  const [springData, setSpringData] = useState<Record<string, { compression: number; elasticPE: number; currentLength: number; restLength: number }>>({});

  const handleAddObject = useCallback((type: "box" | "ball" | "ramp" | "rope" | "spring", x: number, y: number) => {
    const id = `${type}_${Date.now()}_${Math.random()}`;
    let body: Matter.Body;
    let length = 60; // Default values
    let height = 60;

    if (type === "spring") {
      // Spring: fixed anchor at drop point; free end points right (straight line).
      body = Matter.Bodies.circle(x, y, 14, {
        isStatic: true,
        render: { fillStyle: "#22c55e" },
      });
      const newObj: PhysicsObject = {
        id,
        body,
        type: "spring",
        springAngle: 0,
        restLength: 100,
        springStiffness: 0.08,
      };
      setObjects((prev) => [...prev, newObj]);
      return;
    }

    if (type === "rope") {
      // Rope anchor: static circle, draggable via mouse (Matter.js allows dragging static bodies)
      body = Matter.Bodies.circle(x, y, 18, {
        isStatic: true,
        render: { fillStyle: "#a78bfa" },
      });
      const newObj: PhysicsObject = {
        id,
        body,
        type: "rope",
        connectedObjectId: null,
      };
      setObjects((prev) => [...prev, newObj]);
      return;
    }

    if (type === "box") {
      length = 60;
      height = 60;
      body = Matter.Bodies.rectangle(x, y, length, height, {
        restitution: 0.4,
        friction: 0.2,
        render: { fillStyle: "#58a6ff" },
        slop: 0,
        density: 0.001,
        isStatic: false, // Default: not fixed
      });
    } else if (type === "ball") {
      length = 56; // diameter
      height = 56;
      body = Matter.Bodies.circle(x, y, length / 2, {
        restitution: 0.8,
        friction: 0.02,
        render: { fillStyle: "#f97316" },
        slop: 0,
        density: 0.001,
        isStatic: false, // Default: not fixed
      });
    } else {
      // Ramp - triangle shape
      length = 120; // base length
      height = 40; // height
      const halfLength = length / 2;
      const halfHeight = height / 2;
      const vertices = [
        { x: -halfLength, y: halfHeight },   // Bottom left
        { x: halfLength, y: halfHeight },    // Bottom right
        { x: halfLength, y: -halfHeight },   // Top right (slope)
      ];
      body = Matter.Bodies.fromVertices(x, y, [vertices], {
        restitution: 0.1, // Lower restitution for less bounciness
        friction: 0.5,
        render: { fillStyle: "#10b981" },
        slop: 0,
        density: 0.001,
        isStatic: false, // Default: not fixed
      });
    }

    const newObj: PhysicsObject = { 
      id, 
      body, 
      type,
      fixed: false, // Default: not fixed
      length,
      height,
    };
    setObjects((prev) => [...prev, newObj]);
  }, []);

  // Handle delete key and R (rotate spring direction) - but not when typing in input
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement;
      if (target.tagName === "INPUT" || target.tagName === "TEXTAREA") {
        return;
      }
      // R / Shift+R: rotate spring direction (0° = right, 90° = down, 180° = left, 270° = up; full circle)
      if (e.key === "r" || e.key === "R") {
        if (selectedObject?.type === "spring") {
          e.preventDefault();
          const delta = Math.PI / 12; // 15°
          const dir = e.shiftKey ? -1 : 1;
          setObjects((prev) =>
            prev.map((obj) => {
              if (obj.id !== selectedObject.id) return obj;
              let a = (obj.springAngle ?? 0) + dir * delta;
              a = ((a % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI); // wrap to [0, 2π)
              return { ...obj, springAngle: a };
            })
          );
        }
        return;
      }
      if ((e.key === "Delete" || e.key === "Backspace") && selectedObject) {
        e.preventDefault();
        const idToDelete = selectedObject.id;
        setObjects((prev) =>
          prev.filter((obj) => obj.id !== idToDelete && obj.connectedObjectId !== idToDelete)
        );
        setSelectedObject(null);
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [selectedObject]);

  const handleDragStart = (e: React.DragEvent, type: "box" | "ball" | "ramp" | "rope" | "spring") => {
    e.dataTransfer.setData("objectType", type);
  };

  const handleRopeConnectToObject = useCallback((ropeId: string, objectId: string) => {
    setObjects((prev) =>
      prev.map((obj) =>
        obj.id === ropeId ? { ...obj, connectedObjectId: objectId } : obj
      )
    );
  }, []);

  const handleObjectSelect = useCallback((obj: PhysicsObject | null) => {
    setSelectedObject(obj);
  }, []);

  // State for live object data
  const [objectData, setObjectData] = useState<{
    position: { x: number; y: number };
    displacement: { x: number; y: number; total: number };
    velocity: { x: number; y: number; total?: number };
    initialVelocity: { x: number; y: number; total: number };
    speed: number;
    acceleration: {
      x: number;
      y: number;
      total: number;
      components: {
        x: { normal: number; friction: number; air: number; tension: number; spring: number };
        y: { gravity: number; normal: number; friction: number; air: number; tension: number; spring: number };
      };
    };
    angle: number;
    angularVelocity: number;
    mass: number;
    kineticEnergy: number;
    potentialEnergy: number;
    totalEnergy: number;
    thermalEnergy: number;
    energyTransfer: string | null;
    /** True when Ek+Ep > total and (on spring now or left spring within last 2s) */
    recentlyLaunchedFromSpring?: boolean;
    momentum: { x: number; y: number; total: number };
    impulse: { x: number; y: number; total: number };
    forces: {
      Fn: { x: number; y: number; total: number; direction?: string; isCircular?: boolean };
      Ff: { x: number; y: number; total: number; direction?: string; isCircular?: boolean };
      Fair: { x: number; y: number; total: number; direction?: string; isCircular?: boolean };
      Fg: { x: number; y: number; total: number; direction?: string; isCircular?: boolean };
      Ft?: { x: number; y: number; total: number; direction?: string; isCircular?: boolean };
      Fs?: { x: number; y: number; total: number; direction?: string };
      Fapp?: { x: number; y: number; total: number; direction?: string; isCircular?: boolean };
      Fc?: { x: number; y: number; total: number; direction?: string };
    };
    friction: number;
    time: number;
  } | null>(null);

  // Update object data in real-time
  const prevVelocityRef = useRef<{ x: number; y: number } | null>(null);
  const prevTimeRef = useRef<number | null>(null);
  const prevSelectedIdRef = useRef<string | null>(null);

  useEffect(() => {
    if (!selectedObject) {
      setObjectData(null);
      startTimeRef.current = null;
      prevVelocityRef.current = null;
      prevTimeRef.current = null;
      initialEnergyRef.current = null;
      prevSelectedIdRef.current = null;
      releasePositionRef.current = null;
      initialVelocityRef.current = null;
      return;
    }

    // Reset timer and kinematics baseline when a different object is selected
    if (prevSelectedIdRef.current !== selectedObject.id) {
      prevSelectedIdRef.current = selectedObject.id;
      startTimeRef.current = Date.now();
      prevTimeRef.current = Date.now();
      prevVelocityRef.current = null;
      initialEnergyRef.current = null;
      releasePositionRef.current = null;
      initialVelocityRef.current = null;
    }

    const updateData = () => {
      // Rope without connection: show connect prompt, no physics data
      if (selectedObject.type === "rope" && !selectedObject.connectedObjectId) {
        setObjectData(null);
        return;
      }
      const body = selectedObject.body;
      if (!body || !body.position) {
        setObjectData(null);
        return;
      }

      const pos = body.position;
      const vel = body.velocity;
      const angle = body.angle;
      const angularVel = body.angularVelocity;
      const mass = body.mass;
      const currentTime = Date.now();

      // Calculate kinematics
      const speed = Math.sqrt(vel.x * vel.x + vel.y * vel.y);
      const time = startTimeRef.current ? (currentTime - startTimeRef.current) / 1000 : 0;

      // Displacement from release point (0,0 = where let go). Set origin on first update if not from drag.
      if (!releasePositionRef.current && !isDraggingRef.current) {
        releasePositionRef.current = { x: pos.x, y: pos.y };
        initialVelocityRef.current = { x: vel.x, y: vel.y };
      }
      const releasePos = releasePositionRef.current;
      const dispX = releasePos ? pos.x - releasePos.x : 0;
      const dispY = releasePos ? pos.y - releasePos.y : 0;
      const displacementTotal = Math.sqrt(dispX * dispX + dispY * dispY);

      // Initial velocity = velocity at release (stored when let go or on first update)
      const initVel = initialVelocityRef.current ?? { x: vel.x, y: vel.y };
      const initVelTotal = Math.sqrt(initVel.x * initVel.x + initVel.y * initVel.y);

      // Acceleration: a = F_net / m. Include all forces (Fg, Fn, Ff, Fair, Ft).
      // Ft on a rope provides centripetal acceleration (a_c = v²/r).
      const fd = forceDataRef.current;
      const FgX = fd?.Fg?.x ?? 0;
      const FgY = fd?.Fg?.y ?? gravityY * mass;
      const FnX = fd?.Fn?.x ?? 0;
      const FnY = fd?.Fn?.y ?? 0;
      const FfX = fd?.Ff?.x ?? 0;
      const FfY = fd?.Ff?.y ?? 0;
      const FairX = fd?.Fair?.x ?? (speed > 0 ? -0.001 * speed * speed * vel.x / speed : 0);
      const FairY = fd?.Fair?.y ?? (speed > 0 ? -0.001 * speed * speed * vel.y / speed : 0);
      const FtX = fd?.Ft?.x ?? 0;
      const FtY = fd?.Ft?.y ?? 0;
      const FsX = fd?.Fs?.x ?? 0;
      const FsY = fd?.Fs?.y ?? 0;
      const accelX = (FgX + FnX + FfX + FairX + FtX + FsX) / mass;
      const accelY = (FgY + FnY + FfY + FairY + FtY + FsY) / mass;
      const acceleration = Math.sqrt(accelX * accelX + accelY * accelY);
      const components = {
        x: { normal: FnX / mass, friction: FfX / mass, air: FairX / mass, tension: FtX / mass, spring: FsX / mass },
        y: { gravity: FgY / mass, normal: FnY / mass, friction: FfY / mass, air: FairY / mass, tension: FtY / mass, spring: FsY / mass },
      };
      
      // Update previous values for next calculation
      prevVelocityRef.current = { x: vel.x, y: vel.y };
      prevTimeRef.current = currentTime;

      // Calculate energy
      const kineticEnergy = 0.5 * mass * speed * speed;
      // Ep = 0 when object's BOTTOM is on ground (not center). Use bounds.max.y = lowest point.
      const bottomY = body.bounds?.max?.y ?? pos.y;
      const heightAboveGround = Math.max(0, groundLevelY - bottomY);
      const potentialEnergy = mass * Math.abs(gravityY) * heightAboveGround;
      const mechanicalEnergy = kineticEnergy + potentialEnergy;

      // Total energy: set when user RELEASES object (onDragEnd). Don't set while dragging.
      if (initialEnergyRef.current === null && !isDraggingRef.current) {
        initialEnergyRef.current = mechanicalEnergy;
      }
      const totalEnergy = initialEnergyRef.current ?? mechanicalEnergy;
      const thermalEnergy = Math.max(0, totalEnergy - mechanicalEnergy);

      // Energy transfer direction: Ep↔Ek when falling/rising; Ek→Thermal when dissipative; Ek→E_elastic when hitting spring
      const fdForTransfer = forceDataRef.current;
      const hasSpringContact = (fdForTransfer?.Fs?.total ?? 0) > 0.01;
      const isFalling = vel.y > 0.1;
      const isRising = vel.y < -0.1;
      const energyTransfer = hasSpringContact ? "Ek → E_elastic (spring)" : thermalEnergy > 0.01 ? "Ek → Thermal (friction, air resistance)" : isFalling ? "Ep → Ek" : isRising ? "Ek → Ep" : null;

      // Calculate momentum p = mv
      const momentumX = mass * vel.x;
      const momentumY = mass * vel.y;
      const momentumTotal = Math.sqrt(momentumX * momentumX + momentumY * momentumY);

      // Impulse J = Δp = mΔv (change in momentum since last frame)
      let impulseX = 0;
      let impulseY = 0;
      if (prevVelocityRef.current) {
        impulseX = mass * (vel.x - prevVelocityRef.current.x);
        impulseY = mass * (vel.y - prevVelocityRef.current.y);
      }
      const impulseTotal = Math.sqrt(impulseX * impulseX + impulseY * impulseY);

      // Force totals for display (FgX,FnX etc already from fd above)
      const FgTotal = fd?.Fg?.total ?? Math.abs(FgY);
      const FnTotal = fd?.Fn?.total ?? 0;
      const FfTotal = fd?.Ff?.total ?? 0;
      const FairTotal = fd?.Fair?.total ?? Math.sqrt(FairX * FairX + FairY * FairY);
      const FtTotal = fd?.Ft?.total ?? 0;
      const FsTotal = fd?.Fs?.total ?? 0;
      if (FsTotal > 0.01) lastSpringContactTimeRef.current = Date.now();
      const recentlyLaunchedFromSpring =
        mechanicalEnergy > totalEnergy + 0.01 &&
        (FsTotal > 0.01 || Date.now() - lastSpringContactTimeRef.current < 2000);

      setObjectData({
        position: { x: pos.x, y: pos.y },
        displacement: { x: dispX, y: dispY, total: displacementTotal },
        velocity: { x: vel.x, y: vel.y, total: speed },
        initialVelocity: { x: initVel.x, y: initVel.y, total: initVelTotal },
        speed,
        acceleration: { x: accelX, y: accelY, total: acceleration, components },
        angle: (angle * 180) / Math.PI,
        angularVelocity: angularVel,
        mass,
        kineticEnergy,
        potentialEnergy,
        totalEnergy,
        thermalEnergy,
        energyTransfer,
        recentlyLaunchedFromSpring,
        momentum: { x: momentumX, y: momentumY, total: momentumTotal },
        impulse: { x: impulseX, y: impulseY, total: impulseTotal },
        forces: {
          Fg: { x: FgX, y: FgY, total: FgTotal, direction: fd?.Fg?.direction ?? formatForceDirection(FgX, FgY), isCircular: fd?.Fg?.isCircular },
          Fn: { x: FnX, y: FnY, total: FnTotal, direction: fd?.Fn?.direction ?? formatForceDirection(FnX, FnY), isCircular: fd?.Fn?.isCircular },
          Ff: { x: FfX, y: FfY, total: FfTotal, direction: fd?.Ff?.direction ?? formatForceDirection(FfX, FfY), isCircular: fd?.Ff?.isCircular },
          Fair: { x: FairX, y: FairY, total: FairTotal, direction: fd?.Fair?.direction ?? formatForceDirection(FairX, FairY), isCircular: fd?.Fair?.isCircular },
          ...(FtTotal > 0 && { Ft: { x: FtX, y: FtY, total: FtTotal, direction: fd?.Ft?.direction ?? formatForceDirection(FtX, FtY), isCircular: fd?.Ft?.isCircular } }),
          ...(FsTotal > 0 && { Fs: { x: FsX, y: FsY, total: FsTotal, direction: fd?.Fs?.direction ?? formatForceDirection(FsX, FsY) } }),
        },
        friction: (body as any).friction || 0.2,
        time,
      });
    };

    updateData();
    const interval = setInterval(updateData, 16);
    return () => clearInterval(interval);
  }, [selectedObject, gravityY, groundLevelY]);

  // Update input values when selected object changes (not when objectData updates)
  useEffect(() => {
    if (selectedObject) {
      if (selectedObject.type === "rope" && !selectedObject.connectedObjectId) {
        setMassInput("");
        setFrictionInput("");
        setLengthInput("");
        setHeightInput("");
        setSpringStiffnessInput("");
        return;
      }
      if (selectedObject.type === "spring") {
        setMassInput("");
        setFrictionInput("");
        setLengthInput("");
        setHeightInput("");
        setSpringStiffnessInput((selectedObject.springStiffness ?? 0.08).toFixed(3));
        return;
      }
      const body = selectedObject.body;
      const mass = body.mass;
      const friction = (body as any).friction || 0.2;
      const length = selectedObject.length || (selectedObject.type === "ball" ? body.circleRadius! * 2 : selectedObject.type === "box" ? 60 : 120);
      const height = selectedObject.height || (selectedObject.type === "ball" ? body.circleRadius! * 2 : selectedObject.type === "box" ? 60 : 40);
      setMassInput(mass.toFixed(2));
      setFrictionInput(friction.toFixed(2));
      setLengthInput(length.toFixed(0));
      setHeightInput(height.toFixed(0));
    } else {
      // Clear inputs when no object is selected
      setMassInput("");
      setFrictionInput("");
      setLengthInput("");
      setHeightInput("");
      setSpringStiffnessInput("");
    }
  }, [selectedObject?.id]); // Only update when the selected object ID changes, not on every objectData update

  return (
    <Flex h="100vh" bg="#060914" color="white" overflow="hidden">
      {/* Left panel - Toolbox */}
      <Box
        w="280px"
        p={4}
        borderRight="1px solid #1b2440"
        overflowY="auto"
        bg="#0a0f1a"
      >
        <Heading size="md" mb={4} color="#58a6ff">
          Toolbox
        </Heading>
        <Text fontSize="sm" mb={4} opacity={0.7}>
          Drag objects into the sandbox
        </Text>

        <VStack spacing={3} align="stretch">
          <Box
            p={3}
            border="2px dashed #1b2440"
            borderRadius="8px"
            cursor="grab"
            draggable
            onDragStart={(e) => handleDragStart(e, "box")}
            _hover={{ borderColor: "#58a6ff", bg: "#0f1625" }}
            _active={{ cursor: "grabbing" }}
          >
            <HStack>
              <Box w="40px" h="40px" bg="#58a6ff" borderRadius="4px" />
              <VStack align="start" spacing={0}>
                <Text fontWeight="bold">Box</Text>
                <Text fontSize="xs" opacity={0.7}>
                  Drag to add
                </Text>
              </VStack>
            </HStack>
          </Box>

          <Box
            p={3}
            border="2px dashed #1b2440"
            borderRadius="8px"
            cursor="grab"
            draggable
            onDragStart={(e) => handleDragStart(e, "ball")}
            _hover={{ borderColor: "#f97316", bg: "#0f1625" }}
            _active={{ cursor: "grabbing" }}
          >
            <HStack>
              <Box w="40px" h="40px" bg="#f97316" borderRadius="50%" />
              <VStack align="start" spacing={0}>
                <Text fontWeight="bold">Ball</Text>
                <Text fontSize="xs" opacity={0.7}>
                  Drag to add
                </Text>
              </VStack>
            </HStack>
          </Box>

          <Box
            p={3}
            border="2px dashed #1b2440"
            borderRadius="8px"
            cursor="grab"
            draggable
            onDragStart={(e) => handleDragStart(e, "ramp")}
            _hover={{ borderColor: "#10b981", bg: "#0f1625" }}
            _active={{ cursor: "grabbing" }}
          >
            <HStack>
              <Box
                w="40px"
                h="40px"
                position="relative"
                overflow="hidden"
                flexShrink={0}
              >
                {/* Right triangle = ramp (slope top-left to bottom-right) */}
                <Box
                  w="100%"
                  h="100%"
                  bg="#10b981"
                  style={{ clipPath: "polygon(0 100%, 0 0, 100% 100%)" }}
                />
              </Box>
              <VStack align="start" spacing={0}>
                <Text fontWeight="bold">Ramp</Text>
                <Text fontSize="xs" opacity={0.7}>
                  Drag to add
                </Text>
              </VStack>
            </HStack>
          </Box>

          <Box
            p={3}
            border="2px dashed #1b2440"
            borderRadius="8px"
            cursor="grab"
            draggable
            onDragStart={(e) => handleDragStart(e, "rope")}
            _hover={{ borderColor: "#a78bfa", bg: "#0f1625" }}
            _active={{ cursor: "grabbing" }}
          >
            <HStack>
              <Box w="40px" h="40px" position="relative" flexShrink={0} display="flex" alignItems="center">
                {/* Anchor (circle) + rope line to right */}
                <Box position="absolute" left="4px" w="10px" h="10px" borderRadius="50%" bg="#7c3aed" border="2px solid #a78bfa" />
                <Box position="absolute" left="14px" right="6px" top="50%" h="2px" bg="#a78bfa" transform="translateY(-50%)" />
                <Box position="absolute" right="4px" w="8px" h="8px" borderRadius="50%" bg="#a78bfa" border="1px solid #c4b5fd" />
              </Box>
              <VStack align="start" spacing={0}>
                <Text fontWeight="bold">Metal Rope</Text>
                <Text fontSize="xs" opacity={0.7}>
                  Drop anchor, then click object to connect
                </Text>
              </VStack>
            </HStack>
          </Box>

          <Box
            p={3}
            border="2px dashed #1b2440"
            borderRadius="8px"
            cursor="grab"
            draggable
            onDragStart={(e) => handleDragStart(e, "spring")}
            _hover={{ borderColor: "#22c55e", bg: "#0f1625" }}
            _active={{ cursor: "grabbing" }}
          >
            <HStack>
              <Box w="40px" h="40px" position="relative" flexShrink={0} display="flex" alignItems="center">
                {/* Spring: fixed end (dark) + coil line + free end */}
                <Box position="absolute" left="10px" right="10px" top="50%" h="2px" bg="#22c55e" opacity={0.6} transform="translateY(-50%)" />
                <Box position="absolute" left="2px" w="10px" h="10px" borderRadius="50%" bg="#166534" border="2px solid #22c55e" />
                <Box position="absolute" left="14px" top="50%" w="5px" h="5px" borderRadius="50%" bg="#22c55e" transform="translate(-50%, -50%)" />
                <Box position="absolute" left="22px" top="50%" w="5px" h="5px" borderRadius="50%" bg="#22c55e" transform="translate(-50%, -50%)" />
                <Box position="absolute" right="2px" w="10px" h="10px" borderRadius="50%" bg="#22c55e" border="2px solid #15803d" />
              </Box>
              <VStack align="start" spacing={0}>
                <Text fontWeight="bold">Spring</Text>
                <Text fontSize="xs" opacity={0.7}>
                  Drop to place. Select spring, press R to rotate direction.
                </Text>
              </VStack>
            </HStack>
          </Box>

          <Divider my={2} borderColor="#1b2440" />
        </VStack>
      </Box>

      {/* Main world */}
      <Box flex="1" p={4}>
        {objects.some((o) => o.type === "rope" && !o.connectedObjectId) && (
          <Box mb={2} p={2} bg="#2d1f44" borderRadius="8px" border="1px solid #a78bfa">
            <Text fontSize="sm" color="#a78bfa">Click an object to connect the metal rope</Text>
          </Box>
        )}
        <Box
          h="100%"
          border="1px solid #1b2440"
          borderRadius="12px"
          overflow="hidden"
          bg="#0b1020"
        >
          <PhysicsWorld
            gravityY={internalGravityY}
            onObjectSelect={handleObjectSelect}
            onAddObject={handleAddObject}
            selectedObjectId={selectedObject?.id || null}
            objects={objects}
            objectData={objectData}
            onForceDataUpdate={(data) => {
              forceDataRef.current = data;
              setForceData(data);
            }}
            canvasHeight={canvasHeight}
            onCanvasDimensions={(w, h, groundY) => setGroundLevelY(groundY)}
            onDragChange={(dragging) => {
              isDraggingRef.current = dragging;
              setIsDragging(dragging);
              if (dragging) {
                initialEnergyRef.current = null;
                releasePositionRef.current = null;
                initialVelocityRef.current = null; // Will be set on release
              }
            }}
            onRopeConnectToObject={handleRopeConnectToObject}
            onSpringDataUpdate={(data) => {
              springDataRef.current = data;
              setSpringData(data);
            }}
            onDragEnd={(mech, releasePos, releaseVel) => {
              initialEnergyRef.current = mech;
              releasePositionRef.current = releasePos;
              initialVelocityRef.current = releaseVel;
              startTimeRef.current = Date.now();
              prevTimeRef.current = Date.now();
            }}
          />
        </Box>
      </Box>

      {/* Right panel - Inspector */}
      <Box
        w="340px"
        p={4}
        borderLeft="1px solid #1b2440"
        overflowY="auto"
        bg="#0a0f1a"
      >
        <Heading size="md" mb={4} color="#58a6ff">
          Inspector
        </Heading>

        {/* Global Settings */}
        <Box mb={6}>
          <Text fontWeight="bold" mb={2} fontSize="sm" color="#f97316">
            Global Settings
          </Text>
          <VStack spacing={3} align="stretch">
            <Box>
              <Text fontSize="sm" mb={2}>Gravity (m/s²)</Text>
              <Input
                type="number"
                value={gravityInput}
                onChange={(e) => {
                  // Only update the input value, don't update gravityY yet
                  const val = e.target.value;
                  setGravityInput(val);
                }}
                onKeyDown={(e) => {
                  // Prevent event bubbling so delete key doesn't delete objects
                  e.stopPropagation();
                  // Update gravity on Enter key
                  if (e.key === "Enter") {
                    e.preventDefault();
                    const val = parseFloat(gravityInput);
                    if (!isNaN(val)) {
                      setGravityY(val);
                      setGravityInput(val.toString());
                    } else {
                      setGravityInput(gravityY.toString());
                    }
                    e.currentTarget.blur();
                  }
                }}
                onBlur={(e) => {
                  const val = parseFloat(gravityInput);
                  if (isNaN(val)) {
                    // Invalid input, reset to current gravity
                    setGravityInput(gravityY.toString());
                  } else {
                    // Valid input (including 0), update both
                    setGravityY(val);
                    setGravityInput(val.toString());
                  }
                }}
                onClick={(e) => {
                  // Prevent deselection when clicking input
                  e.stopPropagation();
                }}
                onFocus={(e) => {
                  // Select all text when focused for easy editing
                  e.target.select();
                }}
                size="sm"
                mb={3}
                step={0.01}
              />
              <Slider
                value={gravityY}
                min={-20}
                max={20}
                step={0.1}
                onChange={(v) => {
                  setGravityY(v);
                  setGravityInput(v.toFixed(2));
                }}
                onChangeEnd={(v) => {
                  setGravityY(v);
                  setGravityInput(v.toFixed(2));
                }}
                colorScheme="blue"
              >
                <SliderTrack>
                  <SliderFilledTrack />
                </SliderTrack>
                <SliderThumb />
              </Slider>
            </Box>
          </VStack>
        </Box>

        <Divider my={4} borderColor="#1b2440" />

        {/* Object Properties */}
        <Box>
          <HStack justify="space-between" mb={3}>
            <Text fontWeight="bold" fontSize="sm" color="#f97316">
              Object Properties
            </Text>
            {selectedObject && (
              <Badge colorScheme="blue" fontSize="xs">
                {selectedObject.type}
              </Badge>
            )}
          </HStack>
          
          {selectedObject && selectedObject.type === "rope" && !selectedObject.connectedObjectId ? (
            <Box p={4} bg="#2d1f44" borderRadius="8px" border="1px solid #a78bfa">
              <Text fontSize="sm" color="#a78bfa" fontWeight="bold" mb={2}>Metal Rope anchor</Text>
              <Text fontSize="sm" opacity={0.8}>Click an object to connect the rope</Text>
              <Text fontSize="xs" opacity={0.5} mt={2}>Drag anchor to move • Delete to remove</Text>
            </Box>
          ) : selectedObject && selectedObject.type === "spring" ? (
            <Box p={4} bg="#0f2a1a" borderRadius="8px" border="1px solid #22c55e">
              <Text fontSize="sm" color="#22c55e" fontWeight="bold" mb={2}>Spring</Text>
              <Text fontSize="xs" opacity={0.8} mb={2}>Fixed end (dark) • Free end compresses when hit. Press R / Shift+R to rotate direction (0°–180°).</Text>
              {(() => {
                const data = springData[selectedObject.id];
                if (!data) return <Text fontSize="xs" opacity={0.6}>Loading spring data…</Text>;
                return (
                  <VStack align="stretch" spacing={2} fontSize="xs">
                    <Box p={2} bg="#151b2e" borderRadius="6px" border="1px solid #1b2440">
                      <Text opacity={0.7} mb={2}>Spring constant (k)</Text>
                      <Input
                        value={springStiffnessInput}
                        onChange={(e) => setSpringStiffnessInput(e.target.value)}
                        onBlur={() => {
                          const val = parseFloat(springStiffnessInput);
                          if (!Number.isNaN(val) && val > 0 && selectedObject) {
                            const k = Math.max(0.01, Math.min(1, val));
                            setObjects((prev) =>
                              prev.map((o) =>
                                o.id === selectedObject.id ? { ...o, springStiffness: k } : o
                              )
                            );
                            setSpringStiffnessInput(k.toFixed(3));
                          } else {
                            setSpringStiffnessInput((selectedObject?.springStiffness ?? 0.08).toFixed(3));
                          }
                        }}
                        size="sm"
                        fontFamily="mono"
                        bg="#0f1625"
                        borderColor="#1b2440"
                        _focus={{ borderColor: "#22c55e" }}
                      />
                      <Text opacity={0.5} mt={1} fontSize="xs">0.01–1 (stiffer = higher)</Text>
                    </Box>
                    <Box p={2} bg="#151b2e" borderRadius="6px" border="1px solid #1b2440">
                      <HStack justify="space-between">
                        <Text opacity={0.7}>Elastic PE (E_elastic)</Text>
                        <Text fontWeight="bold" color="#22c55e">{data.elasticPE.toFixed(2)} J</Text>
                      </HStack>
                      <Text opacity={0.5} mt={1}>Energy stored in spring</Text>
                    </Box>
                    <Box p={2} bg="#151b2e" borderRadius="6px" border="1px solid #1b2440">
                      <HStack justify="space-between">
                        <Text opacity={0.7}>Compression</Text>
                        <Text fontWeight="bold">{data.compression.toFixed(1)} px</Text>
                      </HStack>
                    </Box>
                    <Box p={2} bg="#151b2e" borderRadius="6px" border="1px solid #1b2440">
                      <HStack justify="space-between">
                        <Text opacity={0.7}>Current length</Text>
                        <Text>{data.currentLength.toFixed(1)} px</Text>
                      </HStack>
                    </Box>
                    <Box p={2} bg="#151b2e" borderRadius="6px" border="1px solid #1b2440">
                      <HStack justify="space-between">
                        <Text opacity={0.7}>Rest length</Text>
                        <Text>{data.restLength.toFixed(0)} px</Text>
                      </HStack>
                    </Box>
                    {data.elasticPE > 0.01 && (
                      <Box p={2} bg="#0f1625" borderRadius="6px" border="1px solid #22c55e">
                        <Text opacity={0.8} fontSize="xs">Energy transferred to spring (from impacts)</Text>
                      </Box>
                    )}
                  </VStack>
                );
              })()}
            </Box>
          ) : selectedObject && objectData ? (
            <Accordion allowToggle defaultIndex={[0]}>
              {/* Base Properties */}
              <AccordionItem border="none" mb={2}>
                <AccordionButton
                  bg="#0f1625"
                  borderRadius="8px"
                  _hover={{ bg: "#151b2e" }}
                  _expanded={{ bg: "#151b2e" }}
                >
                  <Box flex="1" textAlign="left">
                    <Text fontWeight="bold" fontSize="sm">
                      Base Properties
                    </Text>
                  </Box>
                  <AccordionIcon />
                </AccordionButton>
                <AccordionPanel pb={4} pt={2}>
                  <VStack spacing={2} align="stretch">
                    <Box p={2} bg="#151b2e" borderRadius="6px" border="1px solid #1b2440">
                      <HStack justify="space-between">
                        <Text fontSize="xs" opacity={0.7}>Mass (kg)</Text>
                        <Input
                          type="number"
                          value={massInput}
                          size="xs"
                          w="100px"
                          onChange={(e) => {
                            setMassInput(e.target.value);
                          }}
                          onKeyDown={(e) => {
                            e.stopPropagation();
                            if (e.key === "Enter") {
                              e.preventDefault();
                              const val = parseFloat(massInput);
                              if (!isNaN(val) && val > 0 && selectedObject) {
                                Matter.Body.setMass(selectedObject.body, val);
                                setMassInput(val.toFixed(2));
                              } else {
                                setMassInput(objectData.mass.toFixed(2));
                              }
                              e.currentTarget.blur();
                            }
                          }}
                          onBlur={(e) => {
                            const val = parseFloat(massInput);
                            if (!isNaN(val) && val > 0 && selectedObject) {
                              Matter.Body.setMass(selectedObject.body, val);
                              setMassInput(val.toFixed(2));
                            } else {
                              setMassInput(objectData.mass.toFixed(2));
                            }
                          }}
                          onClick={(e) => e.stopPropagation()}
                          onFocus={(e) => e.target.select()}
                        />
                      </HStack>
                    </Box>
                    <Box p={2} bg="#151b2e" borderRadius="6px" border="1px solid #1b2440">
                      <HStack justify="space-between">
                        <Text fontSize="xs" opacity={0.7}>Friction (μ)</Text>
                        <Input
                          type="number"
                          value={frictionInput}
                          size="xs"
                          w="100px"
                          onChange={(e) => {
                            setFrictionInput(e.target.value);
                          }}
                          onKeyDown={(e) => {
                            e.stopPropagation();
                            if (e.key === "Enter") {
                              e.preventDefault();
                              const val = parseFloat(frictionInput);
                              if (!isNaN(val) && val >= 0 && selectedObject) {
                                // Update friction in the objects array to persist the change
                                setObjects((prev) =>
                                  prev.map((obj) => {
                                    if (obj.id === selectedObject.id) {
                                      obj.body.friction = val;
                                      if (selectedObject.id === obj.id) {
                                        setSelectedObject({ ...obj });
                                      }
                                      return obj;
                                    }
                                    return obj;
                                  })
                                );
                                setFrictionInput(val.toFixed(2));
                              } else {
                                setFrictionInput(objectData.friction.toFixed(2));
                              }
                              e.currentTarget.blur();
                            }
                          }}
                          onBlur={(e) => {
                            const val = parseFloat(frictionInput);
                            if (!isNaN(val) && val >= 0 && selectedObject) {
                              // Update friction in the objects array to persist the change
                              setObjects((prev) =>
                                prev.map((obj) => {
                                  if (obj.id === selectedObject.id) {
                                    obj.body.friction = val;
                                    if (selectedObject.id === obj.id) {
                                      setSelectedObject({ ...obj });
                                    }
                                    return obj;
                                  }
                                  return obj;
                                })
                              );
                              setFrictionInput(val.toFixed(2));
                            } else {
                              setFrictionInput(objectData.friction.toFixed(2));
                            }
                          }}
                          onClick={(e) => e.stopPropagation()}
                          onFocus={(e) => e.target.select()}
                        />
                      </HStack>
                    </Box>
                    <Box p={2} bg="#151b2e" borderRadius="6px" border="1px solid #1b2440">
                      <HStack justify="space-between">
                        <Text fontSize="xs" opacity={0.7}>Fixed</Text>
                        <Checkbox
                          isChecked={selectedObject.fixed === true}
                          onChange={(e) => {
                            const isFixed = e.target.checked;
                            setObjects((prev) =>
                              prev.map((obj) => {
                                if (obj.id === selectedObject.id) {
                                  const updated = { ...obj, fixed: isFixed };
                                  // Update body's isStatic property
                                  Matter.Body.setStatic(obj.body, isFixed);
                                  // Update selectedObject state to prevent disappearing
                                  if (selectedObject.id === obj.id) {
                                    setSelectedObject(updated);
                                  }
                                  return updated;
                                }
                                return obj;
                              })
                            );
                          }}
                          colorScheme="green"
                          size="sm"
                        />
                      </HStack>
                    </Box>
                    <Box p={2} bg="#151b2e" borderRadius="6px" border="1px solid #1b2440">
                      <HStack justify="space-between">
                        <Text fontSize="xs" opacity={0.7}>
                          {selectedObject.type === "ball" ? "Diameter" : selectedObject.type === "ramp" ? "Length" : "Length"} (px)
                        </Text>
                        <Input
                          type="number"
                          value={lengthInput}
                          size="xs"
                          w="100px"
                          onChange={(e) => {
                            setLengthInput(e.target.value);
                          }}
                          onKeyDown={(e) => {
                            e.stopPropagation();
                            if (e.key === "Enter") {
                              e.preventDefault();
                              const val = parseFloat(lengthInput);
                              if (!isNaN(val) && val > 0 && selectedObject) {
                                // Update the object's length property
                                setObjects((prev) =>
                                  prev.map((obj) => {
                                    if (obj.id === selectedObject.id) {
                                      const updated = { ...obj, length: val };
                                      // Recreate body with new dimensions
                                      if (obj.type === "box") {
                                        Matter.Body.scale(obj.body, val / (obj.length || 60), 1);
                                      } else if (obj.type === "ball") {
                                        const newRadius = val / 2;
                                        const oldRadius = obj.body.circleRadius || 28;
                                        Matter.Body.scale(obj.body, newRadius / oldRadius, newRadius / oldRadius);
                                      } else if (obj.type === "ramp") {
                                        // For ramp, just update the length property
                                        // Body will be recreated in PhysicsWorld when it detects the change
                                      }
                                      if (selectedObject.id === obj.id) {
                                        setSelectedObject(updated);
                                      }
                                      return updated;
                                    }
                                    return obj;
                                  })
                                );
                                setLengthInput(val.toFixed(0));
                              } else {
                                const currentLength = selectedObject.length || (selectedObject.type === "ball" ? selectedObject.body.circleRadius! * 2 : selectedObject.type === "box" ? 60 : 120);
                                setLengthInput(currentLength.toFixed(0));
                              }
                              e.currentTarget.blur();
                            }
                          }}
                          onBlur={(e) => {
                            const val = parseFloat(lengthInput);
                            if (!isNaN(val) && val > 0 && selectedObject) {
                              // Update the object's length property
                              setObjects((prev) =>
                                prev.map((obj) => {
                                  if (obj.id === selectedObject.id) {
                                    const updated = { ...obj, length: val };
                                    // Recreate body with new dimensions
                                    if (obj.type === "box") {
                                      Matter.Body.scale(obj.body, val / (obj.length || 60), 1);
                                    } else if (obj.type === "ball") {
                                      const newRadius = val / 2;
                                      const oldRadius = obj.body.circleRadius || 28;
                                      Matter.Body.scale(obj.body, newRadius / oldRadius, newRadius / oldRadius);
                                    } else if (obj.type === "ramp") {
                                      // For ramp, just update the length property
                                      // Body will be recreated in PhysicsWorld when it detects the change
                                    }
                                    if (selectedObject.id === obj.id) {
                                      setSelectedObject(updated);
                                    }
                                    return updated;
                                  }
                                  return obj;
                                })
                              );
                              setLengthInput(val.toFixed(0));
                            } else {
                              const currentLength = selectedObject.length || (selectedObject.type === "ball" ? selectedObject.body.circleRadius! * 2 : selectedObject.type === "box" ? 60 : 120);
                              setLengthInput(currentLength.toFixed(0));
                            }
                          }}
                          onClick={(e) => e.stopPropagation()}
                          onFocus={(e) => e.target.select()}
                        />
                      </HStack>
                    </Box>
                    <Box p={2} bg="#151b2e" borderRadius="6px" border="1px solid #1b2440">
                      <HStack justify="space-between">
                        <Text fontSize="xs" opacity={0.7}>
                          {selectedObject.type === "ball" ? "Diameter" : selectedObject.type === "ramp" ? "Height" : "Height"} (px)
                        </Text>
                        <Input
                          type="number"
                          value={heightInput}
                          size="xs"
                          w="100px"
                          onChange={(e) => {
                            setHeightInput(e.target.value);
                          }}
                          onKeyDown={(e) => {
                            e.stopPropagation();
                            if (e.key === "Enter") {
                              e.preventDefault();
                              const val = parseFloat(heightInput);
                              if (!isNaN(val) && val > 0 && selectedObject) {
                                // Update the object's height property
                                setObjects((prev) =>
                                  prev.map((obj) => {
                                    if (obj.id === selectedObject.id) {
                                      const updated = { ...obj, height: val };
                                      // Recreate body with new dimensions
                                      if (obj.type === "box") {
                                        Matter.Body.scale(obj.body, 1, val / (obj.height || 60));
                                      } else if (obj.type === "ball") {
                                        const newRadius = val / 2;
                                        const oldRadius = obj.body.circleRadius || 28;
                                        Matter.Body.scale(obj.body, newRadius / oldRadius, newRadius / oldRadius);
                                      } else if (obj.type === "ramp") {
                                        // For ramp, just update the height property
                                        // Body will be recreated in PhysicsWorld when it detects the change
                                      }
                                      if (selectedObject.id === obj.id) {
                                        setSelectedObject(updated);
                                      }
                                      return updated;
                                    }
                                    return obj;
                                  })
                                );
                                setHeightInput(val.toFixed(0));
                              } else {
                                const currentHeight = selectedObject.height || (selectedObject.type === "ball" ? selectedObject.body.circleRadius! * 2 : selectedObject.type === "box" ? 60 : 40);
                                setHeightInput(currentHeight.toFixed(0));
                              }
                              e.currentTarget.blur();
                            }
                          }}
                          onBlur={(e) => {
                            const val = parseFloat(heightInput);
                            if (!isNaN(val) && val > 0 && selectedObject) {
                              // Update the object's height property
                              setObjects((prev) =>
                                prev.map((obj) => {
                                  if (obj.id === selectedObject.id) {
                                    const updated = { ...obj, height: val };
                                    // Recreate body with new dimensions
                                    if (obj.type === "box") {
                                      Matter.Body.scale(obj.body, 1, val / (obj.height || 60));
                                    } else if (obj.type === "ball") {
                                      const newRadius = val / 2;
                                      const oldRadius = obj.body.circleRadius || 28;
                                      Matter.Body.scale(obj.body, newRadius / oldRadius, newRadius / oldRadius);
                                    } else if (obj.type === "ramp") {
                                      // For ramp, just update the height property
                                      // Body will be recreated in PhysicsWorld when it detects the change
                                    }
                                    if (selectedObject.id === obj.id) {
                                      setSelectedObject(updated);
                                    }
                                    return updated;
                                  }
                                  return obj;
                                })
                              );
                              setHeightInput(val.toFixed(0));
                            } else {
                              const currentHeight = selectedObject.height || (selectedObject.type === "ball" ? selectedObject.body.circleRadius! * 2 : selectedObject.type === "box" ? 60 : 40);
                              setHeightInput(currentHeight.toFixed(0));
                            }
                          }}
                          onClick={(e) => e.stopPropagation()}
                          onFocus={(e) => e.target.select()}
                        />
                      </HStack>
                    </Box>
                  </VStack>
                </AccordionPanel>
              </AccordionItem>

              {/* Kinematics */}
              <AccordionItem border="none" mb={2}>
                <AccordionButton
                  bg="#0f1625"
                  borderRadius="8px"
                  _hover={{ bg: "#151b2e" }}
                  _expanded={{ bg: "#151b2e" }}
                >
                  <Box flex="1" textAlign="left">
                    <Text fontWeight="bold" fontSize="sm">Kinematics</Text>
                  </Box>
                  <AccordionIcon />
                </AccordionButton>
                <AccordionPanel pb={4} pt={2}>
                  {isDragging ? (
                    <Box p={4} bg="#1f2a44" borderRadius="6px" border="1px dashed #3b4a6b">
                      <Text fontSize="sm" opacity={0.8}>Paused — release to set Vi, t, and origin</Text>
                    </Box>
                  ) : (
                  <VStack spacing={2} align="stretch" fontSize="xs">
                    <Box p={2} bg="#151b2e" borderRadius="6px" border="1px solid #1b2440">
                      <HStack mb={1}>
                        <Text opacity={0.7} fontSize="xs">Initial Velocity (Vi)</Text>
                        <Badge size="sm" colorScheme="cyan" fontFamily="mono">{formatForceDirection(objectData.initialVelocity.x, objectData.initialVelocity.y)}</Badge>
                      </HStack>
                      <Text fontSize="sm" fontWeight="bold" mb={1}>Total: {objectData.initialVelocity.total.toFixed(2)} m/s</Text>
                      <HStack spacing={4} fontSize="xs">
                        <Text>X: {objectData.initialVelocity.x.toFixed(2)}</Text>
                        <Text>Y: {objectData.initialVelocity.y.toFixed(2)}</Text>
                      </HStack>
                      <Text fontSize="xs" opacity={0.5} mt={1}>Velocity at release</Text>
                    </Box>
                    <Box p={2} bg="#151b2e" borderRadius="6px" border="1px solid #1b2440">
                      <HStack mb={1}>
                        <Text opacity={0.7} fontSize="xs">Final / Current Velocity (Vf)</Text>
                        <Badge size="sm" colorScheme="cyan" fontFamily="mono">{formatForceDirection(objectData.velocity.x, objectData.velocity.y)}</Badge>
                      </HStack>
                      <Text fontSize="sm" fontWeight="bold" mb={1}>Total: {objectData.speed.toFixed(2)} m/s</Text>
                      <HStack spacing={4} fontSize="xs">
                        <Text>X: {objectData.velocity.x.toFixed(2)}</Text>
                        <Text>Y: {objectData.velocity.y.toFixed(2)}</Text>
                      </HStack>
                    </Box>
                    <Box p={2} bg="#151b2e" borderRadius="6px" border="1px solid #1b2440">
                      <HStack justify="space-between">
                        <Text opacity={0.7} fontSize="xs">Time (since let go)</Text>
                        <Text fontSize="sm" fontWeight="bold">{objectData.time.toFixed(2)} s</Text>
                      </HStack>
                    </Box>
                    <Box p={2} bg="#151b2e" borderRadius="6px" border="1px solid #1b2440">
                      <HStack mb={1}>
                        <Text opacity={0.7} fontSize="xs">Displacement (d)</Text>
                        <Badge size="sm" colorScheme="cyan" fontFamily="mono">{formatForceDirection(objectData.displacement.x, objectData.displacement.y)}</Badge>
                      </HStack>
                      <Text fontSize="sm" fontWeight="bold" mb={1}>Total: {objectData.displacement.total.toFixed(2)} m</Text>
                      <HStack spacing={4} fontSize="xs">
                        <Text>X: {objectData.displacement.x.toFixed(2)}</Text>
                        <Text>Y: {objectData.displacement.y.toFixed(2)}</Text>
                      </HStack>
                      <Text fontSize="xs" opacity={0.5} mt={1}>From release point (0,0)</Text>
                    </Box>
                    <Box p={2} bg="#151b2e" borderRadius="6px" border="1px solid #1b2440">
                      <HStack mb={1}>
                        <Text opacity={0.7} fontSize="xs">Acceleration (a)</Text>
                        <Badge size="sm" colorScheme="cyan" fontFamily="mono">{formatForceDirection(objectData.acceleration.x, objectData.acceleration.y)}</Badge>
                      </HStack>
                      <Text fontSize="sm" fontWeight="bold" mb={1}>Total: {objectData.acceleration.total.toFixed(2)} m/s²</Text>
                      <Text fontSize="xs" opacity={0.7} mb={1}>
                        X: Normal + Friction + Air + Tension = {objectData.acceleration.x.toFixed(2)}
                      </Text>
                      <Text fontSize="xs" opacity={0.7} mb={1}>
                        Y: Gravity + Normal + Friction + Air + Tension = {objectData.acceleration.y.toFixed(2)}
                      </Text>
                      <VStack align="stretch" spacing={1} fontSize="xs" opacity={0.8}>
                        <Text>X: N + Ff + Fair + Ft + Fs</Text>
                        <Text>Y: Fg + N + Ff + Fair + Ft + Fs</Text>
                      </VStack>
                    </Box>
                  </VStack>
                  )}
                </AccordionPanel>
              </AccordionItem>

              {/* Forces */}
              <AccordionItem border="none" mb={2}>
                <AccordionButton
                  bg="#0f1625"
                  borderRadius="8px"
                  _hover={{ bg: "#151b2e" }}
                  _expanded={{ bg: "#151b2e" }}
                >
                  <Box flex="1" textAlign="left">
                    <Text fontWeight="bold" fontSize="sm">Forces</Text>
                  </Box>
                  <AccordionIcon />
                </AccordionButton>
                <AccordionPanel pb={4} pt={2}>
                  <VStack spacing={2} align="stretch" fontSize="xs">
                    {Object.entries(objectData.forces).map(([key, force]) => {
                      const f = force as { x: number; y: number; total: number; direction?: string; isCircular?: boolean };
                      return (
                      <Box key={key} p={2} bg="#151b2e" borderRadius="6px" border="1px solid #1b2440">
                        <HStack mb={1}>
                          <Text opacity={0.7} fontSize="xs">{key}</Text>
                          {f.direction && (
                            <Badge size="sm" colorScheme="cyan" fontFamily="mono">{f.direction}</Badge>
                          )}
                          {f.isCircular && <Badge size="sm" colorScheme="purple">Circular</Badge>}
                        </HStack>
                        <Text fontSize="sm" fontWeight="bold" mb={1}>Total: {f.total.toFixed(2)} N</Text>
                        <HStack spacing={4} fontSize="xs">
                          <Text>X: {f.x.toFixed(2)} N</Text>
                          <Text>Y: {f.y.toFixed(2)} N</Text>
                        </HStack>
                      </Box>
                    );})}
                  </VStack>
                </AccordionPanel>
              </AccordionItem>

              {/* Energy */}
              <AccordionItem border="none" mb={2}>
                <AccordionButton
                  bg="#0f1625"
                  borderRadius="8px"
                  _hover={{ bg: "#151b2e" }}
                  _expanded={{ bg: "#151b2e" }}
                >
                  <Box flex="1" textAlign="left">
                    <Text fontWeight="bold" fontSize="sm">Energy</Text>
                  </Box>
                  <AccordionIcon />
                </AccordionButton>
                <AccordionPanel pb={4} pt={2}>
                  {isDragging ? (
                    <Box p={4} bg="#1f2a44" borderRadius="6px" border="1px dashed #3b4a6b">
                      <Text fontSize="sm" opacity={0.8}>Paused — release to set conserved energy</Text>
                    </Box>
                  ) : (
                  <VStack spacing={2} align="stretch" fontSize="xs">
                    <Box p={2} bg="#151b2e" borderRadius="6px" border="1px solid #1b2440">
                      <HStack justify="space-between">
                        <Text opacity={0.7} fontSize="xs">Kinetic Energy (Ek)</Text>
                        <Text fontSize="sm" fontWeight="bold">{objectData.kineticEnergy.toFixed(2)} J</Text>
                      </HStack>
                    </Box>
                    <Box p={2} bg="#151b2e" borderRadius="6px" border="1px solid #1b2440">
                      <HStack justify="space-between">
                        <Text opacity={0.7} fontSize="xs">Potential Energy (Ep)</Text>
                        <Text fontSize="sm" fontWeight="bold">{objectData.potentialEnergy.toFixed(2)} J</Text>
                      </HStack>
                      <Text fontSize="xs" opacity={0.5} mt={1}>Ep = 0 when bottom touches ground</Text>
                    </Box>
                    <Box p={2} bg="#151b2e" borderRadius="6px" border="1px solid #1b2440">
                      <HStack justify="space-between">
                        <Text opacity={0.7} fontSize="xs">Total Energy (E)</Text>
                        <Text fontSize="sm" fontWeight="bold" color="#58a6ff">{objectData.totalEnergy.toFixed(2)} J</Text>
                      </HStack>
                      <Text fontSize="xs" opacity={0.5} mt={1}>Conserved: E = Ek + Ep + Ethermal</Text>
                    </Box>
                    {objectData.recentlyLaunchedFromSpring && (
                      <Box p={2} bg="#0f2a1a" borderRadius="6px" border="1px solid #22c55e">
                        <HStack>
                          <Text color="#22c55e" fontSize="sm" fontWeight="bold">E_elastic → Ek</Text>
                        </HStack>
                        <Text fontSize="xs" opacity={0.9} mt={1}>
                          Elastic energy added from spring — spring pushed object (or just launched off), so Ek + Ep &gt; E at release.
                        </Text>
                      </Box>
                    )}
                    {objectData.thermalEnergy > 0.01 && (
                      <Box p={2} bg="#2d1f1f" borderRadius="6px" border="1px solid #5c3a3a">
                        <HStack justify="space-between">
                          <Text opacity={0.7} fontSize="xs">Thermal (lost)</Text>
                          <Text fontSize="sm" fontWeight="bold" color="#f97316">{objectData.thermalEnergy.toFixed(2)} J</Text>
                        </HStack>
                        <Text fontSize="xs" opacity={0.7} mt={1} color="#f97316">
                          → Friction, air resistance, inelastic collisions
                        </Text>
                      </Box>
                    )}
                    {objectData.energyTransfer && (
                      <Box p={2} bg="#0f1625" borderRadius="6px" border="1px solid #1b2440">
                        <Text opacity={0.7} fontSize="xs" mb={1}>Energy transfer</Text>
                        <VStack align="stretch" spacing={1} fontSize="sm">
                          {objectData.energyTransfer === "Ep → Ek" && (
                            <>
                              <HStack><Text color="#10b981">Ep</Text><Text>→</Text><Text color="#58a6ff">Ek</Text></HStack>
                              <Text fontSize="xs" opacity={0.7}>Falling: potential → kinetic</Text>
                            </>
                          )}
                          {objectData.energyTransfer === "Ek → Ep" && (
                            <>
                              <HStack><Text color="#58a6ff">Ek</Text><Text>→</Text><Text color="#10b981">Ep</Text></HStack>
                              <Text fontSize="xs" opacity={0.7}>Rising: kinetic → potential</Text>
                            </>
                          )}
                          {objectData.energyTransfer.startsWith("Ek → Thermal") && (
                            <>
                              <HStack><Text color="#58a6ff">Ek</Text><Text>→</Text><Text color="#f97316">Thermal</Text></HStack>
                              <Text fontSize="xs" opacity={0.7}>Friction, air resistance, collisions</Text>
                            </>
                          )}
                          {objectData.energyTransfer.startsWith("Ek → E_elastic") && (
                            <>
                              <HStack><Text color="#58a6ff">Ek</Text><Text>→</Text><Text color="#22c55e">E_elastic</Text></HStack>
                              <Text fontSize="xs" opacity={0.7}>Energy transferred to spring (elastic PE)</Text>
                            </>
                          )}
                        </VStack>
                      </Box>
                    )}
                  </VStack>
                  )}
                </AccordionPanel>
              </AccordionItem>

              {/* Momentum & Impulse */}
              <AccordionItem border="none" mb={2}>
                <AccordionButton
                  bg="#0f1625"
                  borderRadius="8px"
                  _hover={{ bg: "#151b2e" }}
                  _expanded={{ bg: "#151b2e" }}
                >
                  <Box flex="1" textAlign="left">
                    <Text fontWeight="bold" fontSize="sm">Momentum & Impulse</Text>
                  </Box>
                  <AccordionIcon />
                </AccordionButton>
                <AccordionPanel pb={4} pt={2}>
                  <VStack spacing={2} align="stretch" fontSize="xs">
                    <Box p={2} bg="#151b2e" borderRadius="6px" border="1px solid #1b2440">
                      <Text opacity={0.7} mb={1} fontSize="xs">Momentum (p = mv)</Text>
                      <Text fontSize="sm" fontWeight="bold" mb={1}>Total: {objectData.momentum.total.toFixed(2)} kg·m/s</Text>
                      <HStack spacing={4} fontSize="xs">
                        <Text>X: {objectData.momentum.x.toFixed(2)}</Text>
                        <Text>Y: {objectData.momentum.y.toFixed(2)}</Text>
                      </HStack>
                    </Box>
                    <Box p={2} bg="#151b2e" borderRadius="6px" border="1px solid #1b2440">
                      <Text opacity={0.7} mb={1} fontSize="xs">Impulse (J = Δp)</Text>
                      <Text fontSize="sm" fontWeight="bold" mb={1}>Total: {objectData.impulse.total.toFixed(2)} N·s</Text>
                      <HStack spacing={4} fontSize="xs">
                        <Text>X: {objectData.impulse.x.toFixed(2)}</Text>
                        <Text>Y: {objectData.impulse.y.toFixed(2)}</Text>
                      </HStack>
                      <Text fontSize="xs" opacity={0.5} mt={1}>J = mΔv per frame</Text>
                    </Box>
                  </VStack>
                </AccordionPanel>
              </AccordionItem>
            </Accordion>
          ) : (
            <Box p={4} bg="#0f1625" borderRadius="8px">
              <Text fontSize="sm" opacity={0.7} textAlign="center">
                Click on an object to view its properties
        </Text>
            </Box>
          )}
        </Box>
      </Box>
    </Flex>
  );
}
