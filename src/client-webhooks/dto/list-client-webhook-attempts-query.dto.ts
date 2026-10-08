import { ApiPropertyOptional } from "@nestjs/swagger";
import { Transform } from "class-transformer";
import { IsInt, IsOptional, IsUUID, Max, Min } from "class-validator";

export class ListClientWebhookAttemptsQueryDto {
  @ApiPropertyOptional({
    description: "Attempt UUID from the previous page",
    format: "uuid",
  })
  @IsOptional()
  @IsUUID("4")
  cursor?: string;

  @ApiPropertyOptional({ minimum: 1, maximum: 100, default: 50 })
  @Transform(({ value }: { value: unknown }) =>
    typeof value === "string" && /^[1-9][0-9]{0,2}$/.test(value)
      ? Number(value)
      : value,
  )
  @IsInt()
  @Min(1)
  @Max(100)
  limit = 50;
}
