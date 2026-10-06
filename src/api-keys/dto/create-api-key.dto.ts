import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsEnum,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
} from "class-validator";
import { ApiScope } from "../../auth/auth.constants.js";

export class CreateApiKeyDto {
  @ApiProperty({ example: "crm-production" })
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  name!: string;

  @ApiProperty({ enum: ApiScope, isArray: true })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayUnique()
  @IsEnum(ApiScope, { each: true })
  scopes!: ApiScope[];

  @ApiPropertyOptional({
    type: [String],
    description:
      "Optional trusted client networks. Exact IPs are normalized to /32 or /128; an empty list means unrestricted.",
    example: ["203.0.113.0/24", "2001:db8:1234::/48"],
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(32)
  @ArrayUnique()
  @IsString({ each: true })
  @MaxLength(128, { each: true })
  allowedCidrs?: string[];
}
