import { initial } from "@/lib/format";
import { useApp } from "@/store/app";

interface AvatarProps {
  name: string;
  color?: string;
  size?: "sm" | "md" | "lg";
  className?: string;
}

const SIZE = {
  sm: "size-5 text-[10px]",
  md: "size-7 text-xs",
  lg: "size-9 text-sm",
};

export function Avatar({ name, color = "#1c1c20", size = "md", className = "" }: AvatarProps) {
  const src = useApp((store) => store.data?.avatars?.[name]);
  if (src) {
    return (
      <img
        className={`inline-block shrink-0 rounded-full object-cover ${SIZE[size]} ${className}`.trim()}
        src={src}
        alt=""
      />
    );
  }
  return (
    <span
      className={`inline-flex shrink-0 items-center justify-center rounded-full font-medium text-white ${SIZE[size]} ${className}`.trim()}
      style={{ background: color }}
      aria-hidden="true"
    >
      {initial(name)}
    </span>
  );
}
